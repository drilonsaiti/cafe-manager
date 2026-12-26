import type {MessageBoxOptions, OpenDialogOptions, SaveDialogOptions} from 'electron'
import {app, BrowserWindow, dialog} from 'electron'
import {copyFileSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import Database from 'better-sqlite3'
import {
    all,
    backupDir,
    closeDb,
    db,
    dbPath,
    DEFAULTS,
    getSettings,
    invalidateSettings,
    makeBackup,
    one,
    openDb,
    run,
    tx
} from './db'
import type {PreviewData} from './print'
import {daySummaryRows, orderRows, printRows, receiptWidth, sampleOrder, testRows} from './print'
import {historySql} from './reports'
import {cleanSetting} from './settings'
import {runCsv, runReport, shutdownReports} from './reportsClient'
import {
    adminUser,
    checkLock,
    clearFails,
    clearMustSetPin,
    hashPin,
    int,
    markPinConfirmed,
    me,
    mustSetPinNow,
    PIN_RESET,
    pinRule,
    recordFail,
    requirePin,
    sessionUser,
    setSession,
    stripControl,
    text,
    updateSessionUser,
    verifyPin
} from './security'
import type {
    AdminProduct,
    BootData,
    Category,
    Employee,
    HistoryPage,
    HistoryRow,
    LoginResult,
    MoveResult,
    Order,
    OrderItem,
    Product,
    Report,
    Alerts,
    CashCount,
    CashMove,
    DaySummary,
    Drawer,
    SelfChange,
    SettingKey,
    Settings,
    SplitResult,
    StockList,
    TableRow,
    User,
    Workspace
} from '../shared/types'
import {freshUnits, VOID_GRACE_MS} from '../shared/types'
import {businessDayStart, dayStartHourOf, nextBusinessDay} from '../shared/day'

const now = (): number => Date.now()
const win = (): BrowserWindow | undefined => BrowserWindow.getAllWindows()[0]
const saveDlg = (o: SaveDialogOptions) => {
    const w = win();
    return w ? dialog.showSaveDialog(w, o) : dialog.showSaveDialog(o)
}
const openDlg = (o: OpenDialogOptions) => {
    const w = win();
    return w ? dialog.showOpenDialog(w, o) : dialog.showOpenDialog(o)
}
const msgDlg = (o: MessageBoxOptions) => {
    const w = win();
    return w ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o)
}

const PRODUCT_COLS = 'id, category_id AS categoryId, name, price_cents AS priceCents, active'
const ADMIN_PRODUCT_COLS = `${PRODUCT_COLS}, cost_cents AS costCents, quantity, track_stock AS trackStock`
const ORDER_COLS = `o.id, o.table_id AS tableId, o.table_name AS tableName, o.employee_id AS employeeId,
  o.employee_name AS employeeName, o.status, o.opened_at AS openedAt, o.closed_at AS closedAt, o.total_cents AS totalCents,
  o.subtotal_cents AS subtotalCents, o.discount_pct AS discountPct, o.discount_reason AS discountReason, o.discount_by AS discountBy`

/** Order subtotal and charged total, as SQL on the `orders` row being updated (discount in %, rounded to the cent). */
const SUBTOTAL_SQL = '(SELECT COALESCE(SUM(qty * price_cents), 0) FROM order_items WHERE order_id = orders.id)'
const TOTAL_SQL = `${SUBTOTAL_SQL} - CAST(ROUND(${SUBTOTAL_SQL} * discount_pct / 100.0) AS INTEGER)`

type ItemRow = {
    id: number;
    order_id: number;
    product_id: number | null;
    name: string;
    price_cents: number;
    cost_cents: number;
    qty: number;
    added_at: number
    last_added_at: number
    fresh_qty: number
    note: string | null
}
/** Units of a line added in the last VOID_GRACE_MS. Only these can be taken off without recording a void. */
const fresh = (it: ItemRow): number => freshUnits({qty: it.qty, lastAddedAt: it.last_added_at, freshQty: it.fresh_qty}, now())
/** SQL that adds `?` units to a line and keeps its "recently added" counter (params: units, now, units, now, id). */
const ADD_UNITS = `UPDATE order_items SET qty=qty+?,
    fresh_qty=CASE WHEN ?-last_added_at<=${VOID_GRACE_MS} THEN fresh_qty+? ELSE ? END, last_added_at=? WHERE id=?`
type OrderHead = Omit<Order, 'items' | 'payment'> & {
    pMethod: 'CASH' | 'CARD' | null;
    pAt: number | null;
    pBy: string | null
}

// ---------- small caches ----------
// Only presentation data is cached (menu list, top-10). Prices and totals are ALWAYS read from the database
// when an item is added or an order is paid, so a stale cache can never produce a wrong order or payment.
// Every writer of this data calls bumpMenu()/resets topCache, there is no time-based guessing except the daily
// roll-over of the "last 30 days" window.
let menuVersion = 1
let menuCache: { version: number; categories: Category[]; products: Product[] } | null = null
let topCache: { day: string; at: number; products: Product[] } | null = null
/** Payments since the ranking was computed. The ranking is refreshed at most every TOP_REFRESH_MS. */
let topDirty = false
const TOP_REFRESH_MS = 10 * 60_000
const bumpMenu = (): void => {
    menuVersion++;
    menuCache = null;
    topCache = null
}

function activeMenu(): { version: number; categories: Category[]; products: Product[] } {
    if (!menuCache) {
        menuCache = {
            version: menuVersion,
            categories: all<Category>('SELECT id, name, active FROM categories WHERE active=1 ORDER BY sort, id'),
            products: all<Product>(`SELECT ${PRODUCT_COLS}
                                    FROM products
                                    WHERE active = 1
                                    ORDER BY sort, name`)
        }
    }
    return menuCache
}

/** Top 10 products of the last 30 days (paid orders), padded from the menu while there is little history. */
function topProducts(): Product[] {
    const day = new Date().toDateString()
    if (topCache && topCache.day === day) {
        if (topDirty && now() - topCache.at >= TOP_REFRESH_MS) refreshTop() // rebuilt after this reply
        return topCache.products
    }
    return computeTop(day)
}

function computeTop(day: string): Product[] {
    topDirty = false
    const top = all<Product>(
        `SELECT p.id, p.category_id AS categoryId, p.name, p.price_cents AS priceCents, p.active
         FROM products p
                  JOIN order_items i ON i.product_id = p.id
                  JOIN orders o ON o.id = i.order_id
         WHERE o.status = 'PAID'
           AND o.closed_at >= ?
           AND p.active = 1
         GROUP BY p.id
         ORDER BY SUM(i.qty) DESC, p.name LIMIT 10`, now() - 30 * 864e5)
    let products = top
    if (top.length < 10) {
        const ids = new Set(top.map((p) => p.id))
        products = [...top, ...activeMenu().products.filter((p) => !ids.has(p.id))].slice(0, 10)
    }
    topCache = {day, at: now(), products}
    return products
}

/** Quantity left for every active product that tracks stock. */
const stockList = (): StockList =>
    (all<{ id: number; quantity: number }>('SELECT id, quantity FROM products WHERE track_stock=1 AND active=1'))
        .map((r) => [r.id, r.quantity])

const audit = (action: string, detail: string, cents = 0): void => {
    const u = sessionUser()
    run('INSERT INTO audit_log(at, employee_id, employee_name, action, detail, cents) VALUES (?,?,?,?,?,?)',
        now(), u?.id ?? null, u?.name ?? null, action, detail, cents)
}

const listTables = (): TableRow[] =>
    all<TableRow>(`SELECT t.id,
                          t.name,
                          o.id            AS orderId,
                          o.opened_at     AS openedAt,
                          o.total_cents   AS totalCents,
                          o.employee_name AS employeeName
                   FROM cafe_tables t
                            LEFT JOIN orders o ON o.table_id = t.id AND o.status = 'OPEN'
                   WHERE t.active = 1
                   ORDER BY t.sort, t.id`)

/** hasPin: the login screen asks for a PIN. A PIN marked for reset is chosen anew after login instead. */
const HAS_PIN = `(pin_hash IS NOT NULL AND pin_hash <> '${PIN_RESET}') AS hasPin`
const activeEmployees = (): Employee[] =>
    all<Employee>(`SELECT id, name, is_admin AS isAdmin, active, ${HAS_PIN} FROM employees WHERE active=1 ORDER BY name`)

type PinRow = { id: number; name: string; pin_hash: string | null; is_admin: number; active: number }
const pinRow = (id: number): PinRow | undefined =>
    one<PinRow>('SELECT id, name, pin_hash, is_admin, active FROM employees WHERE id=?', id)
const realPin = (h: string | null): h is string => !!h && h !== PIN_RESET

/**
 * Checks an employee's PIN with the lockout. The attempt is counted BEFORE the (async) check, so guesses sent in
 * parallel all hit the lockout; a correct PIN clears the count. Old hash formats are upgraded on success.
 */
async function checkPin(e: PinRow, pin: string): Promise<void> {
    checkLock(e.id)
    recordFail(e.id)
    const v = await verifyPin(e.pin_hash!, pin)
    if (!v.ok) throw new Error('Wrong PIN')
    clearFails(e.id)
    if (v.legacy) run('UPDATE employees SET pin_hash=? WHERE id=?', await hashPin(pin), e.id)
}

// ---------- orders ----------
/** Two statements: order header (+ payment, if any) and its lines. */
function loadOrder(id: number): Order | null {
    const h = one<OrderHead>(
        `SELECT ${ORDER_COLS}, p.method AS pMethod, p.paid_at AS pAt, p.employee_name AS pBy
         FROM orders o
                  LEFT JOIN payments p ON p.order_id = o.id
         WHERE o.id = ?`, id)
    if (!h) return null
    const items = all<OrderItem>(
        `SELECT id, product_id AS productId, name, price_cents AS priceCents, qty, note, added_at AS addedAt,
                last_added_at AS lastAddedAt, fresh_qty AS freshQty
         FROM order_items WHERE order_id=? ORDER BY id`, id)
    const {pMethod, pAt, pBy, ...o} = h
    return {...o, items, payment: pMethod && pAt !== null ? {method: pMethod, paidAt: pAt, employeeName: pBy} : null}
}

const touch = (orderId: number): void => {
    run(`UPDATE orders SET subtotal_cents=${SUBTOTAL_SQL}, total_cents=${TOTAL_SQL} WHERE id=?`, orderId)
}
const empName = (id: number): string | null => one<{
    name: string
}>('SELECT name FROM employees WHERE id=?', id)?.name ?? null

function assertOpen(orderId: number): void {
    const o = one<{ status: string }>('SELECT status FROM orders WHERE id=?', orderId)
    if (!o) throw new Error('Order not found')
    if (o.status !== 'OPEN') throw new Error('This order is already closed and cannot be changed')
}

function logVoid(orderId: number, it: ItemRow, qty: number, employeeId: number): void {
    run('INSERT INTO voids(order_id, name, price_cents, qty, employee_id, employee_name, at) VALUES (?,?,?,?,?,?,?)',
        orderId, it.name, it.price_cents, qty, employeeId, empName(employeeId), now())
}

/** After items were removed: free the table when the order became empty. */
function settle(orderId: number): Order | null {
    touch(orderId)
    if (one('SELECT 1 FROM order_items WHERE order_id=? LIMIT 1', orderId)) return loadOrder(orderId)
    if (one('SELECT 1 FROM voids WHERE order_id=? LIMIT 1', orderId)) run("UPDATE orders SET status='CANCELLED', closed_at=? WHERE id=?", now(), orderId)
    else run('DELETE FROM orders WHERE id=?', orderId)
    return null
}

/** Takes a whole line off. Units added in the last minutes go silently; everything else is recorded as a void. */
function dropLine(it: ItemRow, employeeId: number): void {
    if (it.product_id !== null) run('UPDATE products SET quantity=quantity+? WHERE id=?', it.qty, it.product_id)
    const served = it.qty - fresh(it)
    if (served > 0) logVoid(it.order_id, it, served, employeeId)
    run('DELETE FROM order_items WHERE id=?', it.id)
}

function dropItem(it: ItemRow, employeeId: number): Order | null {
    dropLine(it, employeeId)
    return settle(it.order_id)
}

/** The line and its order's status in one statement. */
const getItem = (id: number): ItemRow => {
    const it = one<ItemRow & { status: string }>(
        `SELECT i.id,
                i.order_id,
                i.product_id,
                i.name,
                i.price_cents,
                i.cost_cents,
                i.qty,
                i.added_at,
                i.last_added_at,
                i.fresh_qty,
                o.status
         FROM order_items i
                  JOIN orders o ON o.id = i.order_id
         WHERE i.id = ?`, id)
    if (!it) throw new Error('Item not found')
    if (it.status !== 'OPEN') throw new Error('This order is already closed and cannot be changed')
    return it
}

const HISTORY_PAGE = 300 // rows sent to the screen; the full period is still available through CSV export

function queryOrders(from: number, to: number, admin: boolean, limit = HISTORY_PAGE): HistoryRow[] {
    return all<HistoryRow>(historySql(admin), from, to, limit)
}

const countOrders = (from: number, to: number): number =>
    one<{ n: number }>("SELECT COUNT(*) n FROM orders WHERE status='PAID' AND closed_at>=? AND closed_at<?", from, to)!.n

/** Staff may only look at today's orders; admins at any period. */
function visibleOrder(id: number): Order | null {
    const o = loadOrder(int(id, 'order'))
    if (o && !me().isAdmin && o.status !== 'OPEN' && (o.closedAt ?? 0) < startOfToday()) throw new Error('Only an admin can open older orders')
    return o
}

/** Start of the current business day (Settings → General → day start hour). */
const startOfToday = (): number => businessDayStart(now(), dayStartHourOf(getSettings().dayStartHour))
const businessDay = (): [number, number] => {
    const h = dayStartHourOf(getSettings().dayStartHour)
    const a = businessDayStart(now(), h)
    return [a, nextBusinessDay(a, h)]
}

export const api = {
    // ---------- session ----------
    /** Logs in and returns everything the first screen needs, in one round trip. */
    async login(id: number, pin: string): Promise<LoginResult> {
        int(id, 'employee')
        const given = typeof pin === 'string' ? pin : ''
        checkLock(id)
        const e = pinRow(id)
        if (!e || !e.active) throw new Error('Employee not found')
        if (realPin(e.pin_hash)) await checkPin(e, given)
        const user: User = {id: e.id, name: e.name, isAdmin: e.is_admin}
        // Must choose a (new) PIN before anything else: an admin without one, an admin whose PIN is shorter than
        // the admin rule, or anyone whose PIN was reset because the PIN key was not found on this PC.
        const mustSetPin = e.pin_hash === PIN_RESET || (!!e.is_admin && (!e.pin_hash || !pinRule(true).test(given)))
        setSession(user, mustSetPin)
        return {user, tables: listTables(), mustSetPin}
    },
    logout(): void {
        setSession(null)
    },

    /**
     * The logged-in employee chooses their own PIN. Right after login when a new PIN is required; at any other time
     * the current PIN must be given, so someone at an unattended till cannot take the account over.
     */
    async setOwnPin(pin: string, currentPin?: string): Promise<void> {
        const u = me()
        if (typeof pin !== 'string' || !pinRule(u.isAdmin).test(pin))
            throw new Error(u.isAdmin ? 'An admin PIN must be 6 to 8 digits' : 'PIN must be 4 to 8 digits')
        if (!mustSetPinNow()) {
            const e = pinRow(u.id)
            if (e && realPin(e.pin_hash)) await checkPin(e, typeof currentPin === 'string' ? currentPin : '')
        }
        run('UPDATE employees SET pin_hash=? WHERE id=?', await hashPin(pin), u.id)
        clearMustSetPin()
    },

    /** Re-enter your PIN: allows dangerous actions (see requirePin) for the next 2 minutes. */
    async confirmPin(pin: string): Promise<void> {
        const u = me()
        const e = pinRow(u.id)
        if (!e || !realPin(e.pin_hash)) throw new Error('Set your PIN first')
        await checkPin(e, typeof pin === 'string' ? pin : '')
        markPinConfirmed()
    },

    /** Everything the login screen needs, in one call. */
    getBootData(): BootData {
        return {settings: getSettings(), employees: activeEmployees()}
    },

    // ---------- employees ----------
    listEmployees(includeInactive = false): Employee[] {
        if (includeInactive) adminUser()
        return all<Employee>(`SELECT id, name, is_admin AS isAdmin, active, ${HAS_PIN}
                              FROM employees ${includeInactive ? '' : 'WHERE active=1'}
                              ORDER BY name`)
    },

    /**
     * pin: undefined = keep current, null = remove PIN, string = set new PIN.
     * Every active admin must have a PIN. When the logged-in employee edits their own record the session follows.
     */
    async saveEmployee(e: { id?: number; name: string; pin?: string | null; isAdmin: boolean; active: boolean }): Promise<SelfChange> {
        const name = text(e.name, 'Name')
        const newPin = typeof e.pin === 'string' && e.pin ? e.pin : null
        const before = e.id === undefined ? undefined : pinRow(int(e.id, 'employee'))
        const admin = !!e.isAdmin && !!e.active
        if (newPin && !pinRule(admin).test(newPin))
            throw new Error(admin ? 'An admin PIN must be 6 to 8 digits' : 'PIN must be 4 to 8 digits')
        // Making someone an admin needs a new admin-length PIN (the length of a stored PIN is unknown).
        if (admin && !before?.is_admin && !newPin) throw new Error('An admin PIN must be 6 to 8 digits')
        // Anything that changes who can get into Settings needs the acting admin's PIN typed again.
        const sensitive = newPin !== null || e.pin === null || !!e.isAdmin !== !!before?.is_admin ||
            (!!before?.is_admin && !!e.active !== !!before?.active)
        if (sensitive) requirePin()
        const hash = newPin ? await hashPin(newPin) : null
        const id = tx(() => {
            let id = e.id === undefined ? undefined : int(e.id, 'employee')
            if (id) {
                if (!run('UPDATE employees SET name=?, is_admin=?, active=? WHERE id=?', name, +!!e.isAdmin, +!!e.active, id).changes)
                    throw new Error('Employee not found')
            } else id = Number(run('INSERT INTO employees(name, is_admin, active) VALUES (?,?,?)', name, +!!e.isAdmin, +!!e.active).lastInsertRowid)
            if (e.pin === null) run('UPDATE employees SET pin_hash=NULL WHERE id=?', id)
            else if (hash) run('UPDATE employees SET pin_hash=? WHERE id=?', hash, id)
            if (one('SELECT 1 FROM employees WHERE id=? AND is_admin=1 AND active=1 AND pin_hash IS NULL', id))
                throw new Error('An admin needs a PIN')
            if (one<{ n: number }>('SELECT COUNT(*) n FROM employees WHERE is_admin=1 AND active=1')!.n < 1)
                throw new Error('Keep at least one active admin')
            return id
        })
        const self = sessionUser()
        if (!self || self.id !== id) return undefined
        if (!e.active) {
            setSession(null)
            return {user: null}
        }
        const user: User = {id, name, isAdmin: +!!e.isAdmin}
        updateSessionUser(user)
        return {user}
    },

    // ---------- tables ----------
    listTables,

    saveTable(t: { id?: number; name: string }): void {
        const name = text(t.name, 'Table name', 40)
        if (t.id !== undefined) run('UPDATE cafe_tables SET name=? WHERE id=?', name, int(t.id, 'table'))
        else run('INSERT INTO cafe_tables(name, sort) VALUES (?, (SELECT COALESCE(MAX(sort),0)+1 FROM cafe_tables))', name)
    },

    moveTable(id: number, dir: -1 | 1): void {
        int(id, 'table')
        int(dir, 'direction', -1, 1)
        tx(() => {
            const rows = all<{ id: number }>('SELECT id FROM cafe_tables WHERE active=1 ORDER BY sort, id')
            const i = rows.findIndex((r) => r.id === id)
            const j = i + dir
            if (i < 0 || j < 0 || j >= rows.length) return
            ;[rows[i], rows[j]] = [rows[j], rows[i]]
            rows.forEach((r, k) => run('UPDATE cafe_tables SET sort=? WHERE id=?', k, r.id))
        })
    },

    deleteTable(id: number): void {
        int(id, 'table')
        if (one("SELECT 1 FROM orders WHERE table_id=? AND status='OPEN'", id)) throw new Error('This table has an open order')
        run('UPDATE cafe_tables SET active=0 WHERE id=?', id)
    },

    /**
     * Open order (any employee): every unit that was already served is recorded as a void under the employee who
     * deletes it, stock goes back, and the order is kept as CANCELLED so its voids stay visible. Only an order with
     * nothing served and no voids disappears completely.
     * Paid/cancelled order (admin only): removed, but the deletion is written to the audit log (shown in Reports)
     * and its voids are kept.
     */
    deleteOrder(id: number): void {
        const user = me()
        int(id, 'order')
        tx(() => {
            const order = one<{ status: string; table_name: string; total_cents: number }>(
                'SELECT status, table_name, total_cents FROM orders WHERE id=?', id)
            if (!order) throw new Error('Order not found')
            if (order.status === 'OPEN') {
                for (const it of all<ItemRow>('SELECT * FROM order_items WHERE order_id=?', id)) dropLine(it, user.id)
                touch(id)
                if (one('SELECT 1 FROM voids WHERE order_id=? LIMIT 1', id)) run("UPDATE orders SET status='CANCELLED', closed_at=? WHERE id=?", now(), id)
                else run('DELETE FROM orders WHERE id=?', id)
                return
            }
            if (!user.isAdmin) throw new Error('Only an admin can delete a closed order')
            requirePin()
            audit(order.status === 'PAID' ? 'paid-order-deleted' : 'order-deleted',
                `#${id} ${order.table_name}`, order.status === 'PAID' ? order.total_cents : 0)
            run('DELETE FROM payments WHERE order_id=?', id)
            run('DELETE FROM order_items WHERE order_id=?', id)
            run('DELETE FROM orders WHERE id=?', id)
        })
        topCache = null
    },

    // ---------- menu ----------
    listCategories: (includeInactive = false): Category[] =>
        all<Category>(`SELECT id, name, active
                       FROM categories ${includeInactive ? '' : 'WHERE active=1'}
                       ORDER BY sort, id`),

    saveCategory(c: { id?: number; name: string; active: boolean }): void {
        const name = text(c.name, 'Category name', 40)
        if (c.id !== undefined) run('UPDATE categories SET name=?, active=? WHERE id=?', name, +!!c.active, int(c.id, 'category'))
        else run('INSERT INTO categories(name, sort) VALUES (?, (SELECT COALESCE(MAX(sort),0)+1 FROM categories))', name)
        bumpMenu()
    },

    /** Admin only: includes the buy price. The order screen gets its (price-only) menu from getTableWorkspace. */
    listProducts: (includeInactive = false): AdminProduct[] =>
        all<AdminProduct>(`SELECT ${ADMIN_PRODUCT_COLS}
                           FROM products ${includeInactive ? '' : 'WHERE active=1'}
                           ORDER BY sort, name`),

    saveProduct(p: {
        id?: number;
        categoryId: number;
        name: string;
        priceCents: number;
        costCents: number;
        quantity?: number;
        trackStock?: boolean;
        active: boolean
    }): void {
        const name = text(p.name, 'Product name', 60)
        const cents = int(p.priceCents, 'sell price (enter something like 1.50)', 0, 10_000_000)
        const cost = int(p.costCents, 'buy price (enter something like 0.60)', 0, 10_000_000)
        const quantity = p.quantity === undefined ? 0 : int(p.quantity, 'quantity', -1_000_000, 1_000_000)
        const track = +!!p.trackStock
        const cat = int(p.categoryId, 'category')
        if (!one('SELECT 1 FROM categories WHERE id=?', cat)) throw new Error('Category not found')
        if (p.id !== undefined) run('UPDATE products SET category_id=?, name=?, price_cents=?, cost_cents=?, quantity=?, track_stock=?, active=? WHERE id=?', cat, name, cents, cost, quantity, track, +!!p.active, int(p.id, 'product'))
        else run('INSERT INTO products(category_id, name, price_cents, cost_cents, quantity, track_stock, active, sort) VALUES (?,?,?,?,?,?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM products))', cat, name, cents, cost, quantity, track, +!!p.active)
        bumpMenu()
    },

    /** Past orders and reports keep the name and prices they were sold with. */
    deleteProduct(id: number): void {
        run('DELETE FROM products WHERE id=?', int(id, 'product'))
        bumpMenu()
    },

    /** Deletes the category together with its products. Returns how many products went with it. */
    deleteCategory(id: number): number {
        int(id, 'category')
        const n = tx(() => {
            const c = run('DELETE FROM products WHERE category_id=?', id).changes
            run('DELETE FROM categories WHERE id=?', id)
            return c
        })
        bumpMenu()
        return n
    },

    // ---------- orders (the acting employee always comes from the session) ----------
    getTableOrder(tableId: number): Order | null {
        const r = one<{ id: number }>("SELECT id FROM orders WHERE table_id=? AND status='OPEN'", int(tableId, 'table'))
        return r ? loadOrder(r.id) : null
    },

    /** Quantity left of every product that tracks stock (small: only those products). */
    getStock: (): StockList => stockList(),

    /**
     * Everything the order screen needs in ONE call. The menu is only included when the caller's copy is out of date
     * (knownMenuVersion), so opening a table normally transfers the order, the 10 most used items and the stock list.
     */
    getTableWorkspace(tableId: number, knownMenuVersion = -1): Workspace {
        int(tableId, 'table')
        const m = activeMenu()
        const r = one<{ id: number }>("SELECT id FROM orders WHERE table_id=? AND status='OPEN'", tableId)
        return {
            order: r ? loadOrder(r.id) : null, top: topProducts(),
            menu: m.version === knownMenuVersion ? null : m, stock: stockList()
        }
    },

    getOrder(id: number): Order | null {
        const o = visibleOrder(id)
        if (o && me().isAdmin) o.costCents = one<{
            c: number
        }>('SELECT COALESCE(SUM(qty*cost_cents),0) c FROM order_items WHERE order_id=?', o.id)!.c
        return o
    },

    /** Adds one unit. Creates the order (table becomes occupied) on the first product. */
    addItem(tableId: number, productId: number): Order | null {
        const user = me()
        int(tableId, 'table')
        int(productId, 'product')
        return tx(() => {
            let orderId = one<{ id: number }>("SELECT id FROM orders WHERE table_id=? AND status='OPEN'", tableId)?.id
            // product price + the matching line of this order in a single statement
            const p = one<{
                id: number;
                name: string;
                price_cents: number;
                cost_cents: number;
                quantity: number;
                track_stock: number;
                item_id: number | null
            }>(
                `SELECT p.id,
                        p.name,
                        p.price_cents,
                        p.cost_cents,
                        p.quantity,
                        p.track_stock,
                        (SELECT i.id
                         FROM order_items i
                         WHERE i.order_id = ?
                           AND i.product_id = p.id
                           AND i.price_cents = p.price_cents
                           AND i.note IS NULL
                         ORDER BY i.id DESC LIMIT 1) AS item_id
                 FROM products p
                 WHERE p.id = ?
                   AND p.active = 1`, orderId ?? 0, productId)
            if (!p) throw new Error('Product not available')
            if (p.track_stock && p.quantity <= 0) throw new Error('Product out of stock')
            run('UPDATE products SET quantity=quantity-1 WHERE id=?', p.id)
            if (!orderId) {
                const t = one<{ name: string }>('SELECT name FROM cafe_tables WHERE id=? AND active=1', tableId)
                if (!t) throw new Error('Table not found')
                orderId = Number(run('INSERT INTO orders(table_id, table_name, employee_id, employee_name, opened_at) VALUES (?,?,?,?,?)',
                    tableId, t.name, user.id, user.name, now()).lastInsertRowid)
            }
            const t = now()
            if (p.item_id) run(ADD_UNITS, 1, t, 1, 1, t, p.item_id)
            else run(`INSERT INTO order_items(order_id, product_id, name, price_cents, cost_cents, qty, added_at, last_added_at, fresh_qty)
                      VALUES (?,?,?,?,?,1,?,?,1)`, orderId, p.id, p.name, p.price_cents, p.cost_cents, t, t)
            touch(orderId)
            return loadOrder(orderId)
        })
    },

    /**
     * Changes quantity by +1 or -1. +1 respects stock like adding the product. -1 takes back a unit added in the
     * last minutes silently; otherwise it is recorded as a void.
     */
    changeQty(itemId: number, delta: 1 | -1): Order | null {
        const employeeId = me().id
        int(itemId, 'item')
        int(delta, 'amount', -1, 1)
        if ((delta as number) === 0) throw new Error('Invalid amount')
        return tx(() => {
            const it = getItem(itemId)
            const nq = it.qty + delta
            if (nq <= 0) return dropItem(it, employeeId)
            if (delta > 0) {
                if (it.product_id !== null) {
                    const p = one<{ quantity: number; track_stock: number }>('SELECT quantity, track_stock FROM products WHERE id=?', it.product_id)
                    if (p?.track_stock && p.quantity <= 0) throw new Error('Product out of stock')
                    run('UPDATE products SET quantity=quantity-1 WHERE id=?', it.product_id)
                }
                const t = now()
                run(ADD_UNITS, 1, t, 1, 1, t, itemId)
            } else {
                if (it.product_id !== null) run('UPDATE products SET quantity=quantity+1 WHERE id=?', it.product_id)
                if (fresh(it) > 0) run('UPDATE order_items SET qty=qty-1, fresh_qty=fresh_qty-1 WHERE id=?', itemId)
                else {
                    logVoid(it.order_id, it, 1, employeeId)
                    run('UPDATE order_items SET qty=qty-1, fresh_qty=0 WHERE id=?', itemId)
                }
            }
            touch(it.order_id)
            return loadOrder(it.order_id)
        })
    },

    /** Note on a line ("oat milk", "no sugar"); empty removes it. Shown on the order and printed on the receipt. */
    setItemNote(itemId: number, note: string | null): Order | null {
        me()
        int(itemId, 'item')
        const clean = note === null || note === undefined || (typeof note === 'string' && !note.trim()) ? null : text(note, 'Note', 60)
        return tx(() => {
            const it = getItem(itemId)
            run('UPDATE order_items SET note=? WHERE id=?', clean, itemId)
            return loadOrder(it.order_id)
        })
    },

    /**
     * Discount in % on the whole order, with a reason ("staff", "regular", "birthday"). Staff may give up to
     * Settings → staff discount limit; admins any. Every change is written to the audit log; 0 removes it.
     */
    setDiscount(orderId: number, pct: number, reason?: string): Order | null {
        const user = me()
        int(orderId, 'order')
        int(pct, 'discount', 0, 100)
        const why = pct > 0 ? text(reason, 'Reason', 40) : null
        const limit = Number(getSettings().staffMaxDiscount) || 0
        if (!user.isAdmin && pct > limit)
            throw new Error(limit ? `Staff can give at most ${limit}% discount` : 'Only an admin can give a discount')
        return tx(() => {
            assertOpen(orderId)
            const before = one<{ table_name: string; discount_pct: number }>(
                'SELECT table_name, discount_pct FROM orders WHERE id=?', orderId)!
            run('UPDATE orders SET discount_pct=?, discount_reason=?, discount_by=? WHERE id=?', pct, why, pct ? user.name : null, orderId)
            touch(orderId)
            const o = loadOrder(orderId)!
            if (pct !== before.discount_pct)
                audit('discount', `#${orderId} ${before.table_name}: ${before.discount_pct}% -> ${pct}%${why ? ` (${why})` : ''}`, o.subtotalCents - o.totalCents)
            return o
        })
    },

    /** Things an admin should know about now (shown after login and in Reports). */
    getAlerts(): Alerts {
        const at = Number(getSettings().lowStockAt) || 0
        return {
            lowStock: at > 0
                ? all<{ name: string; quantity: number }>(
                    'SELECT name, quantity FROM products WHERE track_stock=1 AND active=1 AND quantity<=? ORDER BY quantity, name', at)
                : []
        }
    },

    // ---------- cash drawer (current business day) ----------
    getDrawer: (): Drawer => drawer(),

    /** Cash in the drawer when the day starts. Can be corrected: the latest entry of the day counts. */
    setFloat(cents: number): Drawer {
        int(cents, 'amount', 0, 10_000_000)
        cashMove('float', cents, '')
        return drawer()
    },

    /** Cash put into (change from the bank) or taken out of the drawer (milk bought from the till), with a reason. */
    addCashMove(kind: 'in' | 'out', cents: number, reason: string): Drawer {
        if (kind !== 'in' && kind !== 'out') throw new Error('Invalid entry')
        int(cents, 'amount', 1, 10_000_000)
        cashMove(kind, cents, text(reason, 'Reason', 60))
        return drawer()
    },

    /**
     * Records counted cash. What was expected is stored with it, but only admins see it (and the difference):
     * staff count "blind", so nobody can simply type the expected amount.
     */
    countCash(countedCents: number, note?: string): { expectedCents: number | null; diffCents: number | null } {
        const u = me()
        int(countedCents, 'amount', 0, 100_000_000)
        const memo = note === undefined || note === null || (typeof note === 'string' && !note.trim()) ? '' : text(note, 'Note', 80)
        const expected = expectedCash()
        run('INSERT INTO cash_counts(at, employee_id, employee_name, counted_cents, expected_cents, note) VALUES (?,?,?,?,?,?)',
            now(), u.id, u.name, countedCents, expected, memo)
        return u.isAdmin ? {expectedCents: expected, diffCents: countedCents - expected} : {expectedCents: null, diffCents: null}
    },

    /** End-of-day summary of the current business day: sales, payments, discounts, voids, drawer, open tables. */
    async daySummary(): Promise<DaySummary> {
        adminUser()
        return summary()
    },

    async printDaySummary(): Promise<{ ok: boolean; error?: string }> {
        adminUser()
        try {
            const s = getSettings()
            await printRows(daySummaryRows(await summary(), s), s)
            return {ok: true}
        } catch (e) {
            return {ok: false, error: (e as Error).message}
        }
    },

    removeItem(itemId: number): Order | null {
        const employeeId = me().id
        int(itemId, 'item')
        return tx(() => dropItem(getItem(itemId), employeeId))
    },

    /** Moves the order to another table. If that table already has an open order, both are merged. */
    moveOrder(orderId: number, toTableId: number): MoveResult {
        me()
        int(orderId, 'order')
        int(toTableId, 'table')
        return tx(() => {
            assertOpen(orderId)
            const to = one<{
                id: number;
                name: string
            }>('SELECT id, name FROM cafe_tables WHERE id=? AND active=1', toTableId)
            if (!to) throw new Error('Table not found')
            const own = one<{ table_id: number }>('SELECT table_id FROM orders WHERE id=?', orderId)
            if (own?.table_id === toTableId) throw new Error('The order is already on this table')
            const other = one<{ id: number }>("SELECT id FROM orders WHERE table_id=? AND status='OPEN'", toTableId)
            if (!other) {
                run('UPDATE orders SET table_id=?, table_name=? WHERE id=?', to.id, to.name, orderId)
                return {tableId: to.id, tableName: to.name, merged: false}
            }
            for (const it of all<ItemRow>('SELECT * FROM order_items WHERE order_id=?', orderId)) {
                const same = one<ItemRow>('SELECT * FROM order_items WHERE order_id=? AND product_id IS ? AND price_cents=? AND note IS ?',
                    other.id, it.product_id, it.price_cents, it.note)
                if (same) {
                    // keep the "recently added" units of both lines, so neither becomes a void by merging
                    const f = fresh(it) + fresh(same)
                    run('UPDATE order_items SET qty=qty+?, fresh_qty=?, last_added_at=? WHERE id=?',
                        it.qty, f, Math.max(it.last_added_at, same.last_added_at), same.id)
                    run('DELETE FROM order_items WHERE id=?', it.id)
                } else run('UPDATE order_items SET order_id=? WHERE id=?', other.id, it.id)
            }
            run('UPDATE voids SET order_id=? WHERE order_id=?', other.id, orderId)
            // the merged order keeps its own discount; if it has none it takes the moved order's
            run(`UPDATE orders SET discount_pct=src.discount_pct, discount_reason=src.discount_reason, discount_by=src.discount_by
                 FROM (SELECT discount_pct, discount_reason, discount_by FROM orders WHERE id=?) AS src
                 WHERE orders.id=? AND orders.discount_pct=0 AND src.discount_pct>0`, orderId, other.id)
            // the merged order has been at the table since the earlier of the two
            run('UPDATE orders SET opened_at=MIN(opened_at, (SELECT opened_at FROM orders WHERE id=?)) WHERE id=?', orderId, other.id)
            run('DELETE FROM orders WHERE id=?', orderId)
            touch(other.id)
            return {tableId: to.id, tableName: to.name, merged: true}
        })
    },

    /** One atomic step: close the order (total recomputed from its lines) and record the payment. */
    payOrder(orderId: number, method: 'CASH' | 'CARD'): Order {
        const user = me()
        int(orderId, 'order')
        checkMethod(method)
        const paid = tx(() => {
            const t = now()
            const r = one<{ c: number }>(
                `UPDATE orders
                 SET status='PAID',
                     closed_at=?,
                     subtotal_cents=${SUBTOTAL_SQL},
                     total_cents=${TOTAL_SQL}
                 WHERE id = ?
                   AND status = 'OPEN'
                   AND EXISTS (SELECT 1 FROM order_items WHERE order_id = ?) RETURNING total_cents AS c`, t, orderId, orderId)
            if (!r) {
                assertOpen(orderId)
                throw new Error('The order is empty')
            }
            run('INSERT INTO payments(order_id, method, amount_cents, paid_at, employee_id, employee_name) VALUES (?,?,?,?,?,?)',
                orderId, method, r.c, t, user.id, user.name)
            return loadOrder(orderId)!
        })
        refreshTop()
        return paid
    },

    /**
     * Split bill: pays only the chosen units. They move to a new order that is paid at once (same table, same opening
     * time); the rest stays open on the table. Choosing everything is the same as payOrder.
     */
    payItems(orderId: number, method: 'CASH' | 'CARD', lines: [number, number][]): SplitResult {
        const user = me()
        int(orderId, 'order')
        checkMethod(method)
        if (!Array.isArray(lines) || lines.length === 0 || lines.length > 500) throw new Error('Choose what to pay')
        const want = new Map<number, number>()
        for (const l of lines) {
            if (!Array.isArray(l)) throw new Error('Choose what to pay')
            const q = int(l[1], 'amount', 0, 100_000)
            if (q > 0) want.set(int(l[0], 'item'), (want.get(l[0]) ?? 0) + q)
        }
        if (want.size === 0) throw new Error('Choose what to pay')
        const result = tx((): SplitResult => {
            assertOpen(orderId)
            const items = all<ItemRow>('SELECT * FROM order_items WHERE order_id=?', orderId)
            for (const [id, q] of want) {
                const it = items.find((i) => i.id === id)
                if (!it || q > it.qty) throw new Error('Item not found')
            }
            const total = items.reduce((a, i) => a + i.qty, 0)
            const chosen = [...want.values()].reduce((a, q) => a + q, 0)
            if (chosen === total) {
                const paid = api.payOrder(orderId, method)
                return {paid, rest: paid}
            }
            const o = one<{ table_id: number; table_name: string; employee_id: number | null; employee_name: string | null; opened_at: number
                discount_pct: number; discount_reason: string | null; discount_by: string | null }>(
                'SELECT table_id, table_name, employee_id, employee_name, opened_at, discount_pct, discount_reason, discount_by FROM orders WHERE id=?', orderId)!
            const t = now()
            // inserted as PAID right away, so it never clashes with the table's one open order; same discount as the bill
            const newId = Number(run(`INSERT INTO orders(table_id, table_name, employee_id, employee_name, status, opened_at, closed_at,
                                                         discount_pct, discount_reason, discount_by)
                                      VALUES (?,?,?,?, 'PAID', ?, ?, ?, ?, ?)`,
                o.table_id, o.table_name, o.employee_id, o.employee_name, o.opened_at, t,
                o.discount_pct, o.discount_reason, o.discount_by).lastInsertRowid)
            for (const [id, q] of want) {
                const it = items.find((i) => i.id === id)!
                if (q === it.qty) run('UPDATE order_items SET order_id=? WHERE id=?', newId, id)
                else {
                    run('UPDATE order_items SET qty=qty-?, fresh_qty=MIN(fresh_qty, qty-?) WHERE id=?', q, q, id)
                    run(`INSERT INTO order_items(order_id, product_id, name, price_cents, cost_cents, qty, added_at, last_added_at, fresh_qty, note)
                         VALUES (?,?,?,?,?,?,?,?,0,?)`, newId, it.product_id, it.name, it.price_cents, it.cost_cents, q, it.added_at, it.last_added_at, it.note)
                }
            }
            touch(newId)
            touch(orderId)
            const c = one<{ c: number }>('SELECT total_cents c FROM orders WHERE id=?', newId)!.c
            run('INSERT INTO payments(order_id, method, amount_cents, paid_at, employee_id, employee_name) VALUES (?,?,?,?,?,?)',
                newId, method, c, t, user.id, user.name)
            return {paid: loadOrder(newId)!, rest: loadOrder(orderId)!}
        })
        refreshTop()
        return result
    },

    // ---------- printing ----------
    async printOrder(orderId: number): Promise<{ ok: boolean; error?: string }> {
        try {
            const o = visibleOrder(orderId)
            if (!o) return {ok: false, error: 'Order not found'}
            const s = getSettings()
            await printRows(orderRows(o, s), s)
            return {ok: true}
        } catch (e) {
            return {ok: false, error: (e as Error).message}
        }
    },

    /** The exact rows the printer would get. For an unpaid order, `method` is the payment method chosen so far. */
    previewReceipt(orderId: number, method?: 'CASH' | 'CARD'): PreviewData {
        const o = visibleOrder(orderId)
        if (!o) throw new Error('Order not found')
        const s = getSettings()
        return {rows: orderRows(o, s, method), width: receiptWidth(s)}
    },
    previewSample(): PreviewData {
        const s = getSettings()
        return {rows: orderRows(sampleOrder(s), s), width: receiptWidth(s)}
    },

    async testPrint(): Promise<{ ok: boolean; error?: string }> {
        try {
            const s = getSettings()
            await printRows(testRows(s), s)
            return {ok: true}
        } catch (e) {
            return {ok: false, error: (e as Error).message}
        }
    },

    async listPrinters(): Promise<{ name: string; label: string }[]> {
        const w = win()
        if (!w) return []
        return (await w.webContents.getPrintersAsync()).map((p) => ({name: p.name, label: p.displayName || p.name}))
    },

    // ---------- history & reports ----------
    /** Newest 300 paid orders of the period plus the real total. Staff only see today. */
    listOrders(from: number, to: number): HistoryPage {
        int(from, 'date', 0, 9e15)
        int(to, 'date', 0, 9e15)
        const admin = !!me().isAdmin
        const f = admin ? from : Math.max(from, startOfToday())
        return {rows: queryOrders(f, to, admin), total: countOrders(f, to)}
    },

    /** Deletes all orders, payments and voids. A full backup is saved first, and the reset goes into the audit log. */
    async resetBusinessData(confirmation: string): Promise<void> {
        adminUser()
        if (confirmation !== 'DELETE ALL DATA') throw new Error('Type DELETE ALL DATA to confirm')
        requirePin()
        await makeBackup(join(backupDir(), `before-reset-${Date.now()}.db`))
        tx(() => {
            // Open orders reserve stock; return those units before clearing the orders.
            run(`UPDATE products SET quantity=quantity+(SELECT COALESCE(SUM(i.qty),0)
                 FROM order_items i JOIN orders o ON o.id=i.order_id
                 WHERE o.status='OPEN' AND i.product_id=products.id)
                 WHERE id IN (SELECT i.product_id FROM order_items i JOIN orders o ON o.id=i.order_id
                              WHERE o.status='OPEN' AND i.product_id IS NOT NULL)`)
            run('DELETE FROM payments')
            run('DELETE FROM voids')
            run('DELETE FROM order_items')
            run('DELETE FROM orders')
            audit('business-data-reset', 'All orders, payments and voids deleted (backup saved first)')
        })
        bumpMenu()
        // Deleted rows otherwise stay readable inside the file's free space (and in later backups): rebuild it.
        await shutdownReports()
        try {
            db.exec('VACUUM')
            db.pragma('wal_checkpoint(TRUNCATE)')
        } catch (e) {
            console.error('VACUUM after reset failed', e)
        }
    },

    /** Runs in the reports worker thread: a long period never blocks the order screen. */
    report(from: number, to: number): Promise<Report> {
        return runReport(int(from, 'date', 0, 9e15), int(to, 'date', 0, 9e15))
    },

    /** Every paid order of the period, written by the reports worker thread: times, time at table, cost and profit. */
    async exportCsv(from: number, to: number): Promise<string | null> {
        int(from, 'date', 0, 9e15)
        int(to, 'date', 0, 9e15)
        const r = await saveDlg({
            title: 'Export CSV',
            defaultPath: 'cafe-orders.csv',
            filters: [{name: 'CSV', extensions: ['csv']}]
        })
        if (r.canceled || !r.filePath) return null
        await runCsv(from, to, r.filePath)
        return r.filePath
    },

    // ---------- settings & backup ----------
    getSettings,
    saveSettings(p: Partial<Settings>): void {
        const clean: [string, string][] = []
        for (const [k, v] of Object.entries(p ?? {})) {
            if (Object.hasOwn(DEFAULTS, k)) clean.push([k, cleanSetting(k as SettingKey, v)])
        }
        tx(() => {
            for (const [k, v] of clean) run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, v)
        })
        invalidateSettings()
    },

    /** A full copy of everything (incl. PIN hashes) to a place of the admin's choice: PIN re-entry first. */
    async backupNow(): Promise<string | null> {
        requirePin()
        const d = new Date().toISOString().slice(0, 10)
        const r = await saveDlg({
            title: 'Save backup',
            defaultPath: `cafe-backup-${d}.db`,
            filters: [{name: 'Database', extensions: ['db']}]
        })
        if (r.canceled || !r.filePath) return null
        return makeBackup(r.filePath)
    },

    async restoreBackup(): Promise<boolean> {
        requirePin()
        const r = await openDlg({
            title: 'Choose a backup file',
            properties: ['openFile'],
            filters: [{name: 'Database', extensions: ['db']}]
        })
        if (r.canceled || !r.filePaths[0]) return false
        const file = r.filePaths[0]
        checkBackupFile(file)
        const c = await msgDlg({
            type: 'warning',
            buttons: ['Cancel', 'Replace all data'],
            defaultId: 0,
            cancelId: 0,
            message: 'Replace ALL current data with this backup?',
            detail: 'A safety copy of the current data is saved first.'
        })
        if (c.response !== 1) return false
        await makeBackup(join(backupDir(), `before-restore-${Date.now()}.db`))
        await shutdownReports()
        closeDb()
        try {
            copyFileSync(file, dbPath())
        } catch (e) {
            // e.g. the file is locked by antivirus: the current data is untouched, so simply keep working with it
            openDb()
            throw new Error('The backup could not be copied. Nothing was changed. (' + (e as Error).message + ')')
        }
        rmSync(dbPath() + '-wal', {force: true})
        rmSync(dbPath() + '-shm', {force: true})
        app.relaunch()
        app.exit(0)
        return true
    }
}

/** Only accept a file that looks exactly like our own database: intact, expected tables, no triggers or views. */
export function checkBackupFile(file: string): void {
    try {
        const t = new Database(file, {readonly: true, fileMustExist: true})
        try {
            t.pragma('trusted_schema = OFF') // a crafted file's table definitions may not call functions
            const ok = t.pragma('integrity_check', {simple: true}) === 'ok'
            const tables = t.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name IN ('employees','cafe_tables','categories','products','orders','order_items','payments','voids','settings')").get() as { c: number }
            const extras = t.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type IN ('trigger','view')").get() as { c: number }
            if (!ok || tables.c !== 9 || extras.c !== 0) throw new Error('invalid')
        } finally {
            t.close()
        }
    } catch {
        throw new Error('This file is not a valid Café Manager backup')
    }
}

// ---------- cash drawer helpers ----------
function cashMove(kind: 'float' | 'in' | 'out', cents: number, reason: string): void {
    const u = me()
    run('INSERT INTO cash_moves(at, employee_id, employee_name, kind, cents, reason) VALUES (?,?,?,?,?,?)',
        now(), u.id, u.name, kind, cents, reason)
}

function drawerNumbers(from: number, to: number): { float: number | null; cin: number; cout: number; sales: number } {
    const float = one<{ cents: number }>("SELECT cents FROM cash_moves WHERE kind='float' AND at>=? AND at<? ORDER BY at DESC, id DESC LIMIT 1", from, to)?.cents ?? null
    const m = one<{ cin: number; cout: number }>(`SELECT COALESCE(SUM(CASE WHEN kind='in' THEN cents END),0) cin,
                                                         COALESCE(SUM(CASE WHEN kind='out' THEN cents END),0) cout
                                                  FROM cash_moves WHERE at>=? AND at<?`, from, to)!
    const sales = one<{ c: number }>("SELECT COALESCE(SUM(amount_cents),0) c FROM payments WHERE method='CASH' AND paid_at>=? AND paid_at<?", from, to)!.c
    return {float, cin: m.cin, cout: m.cout, sales}
}

function expectedCash(): number {
    const [a, b] = businessDay()
    const n = drawerNumbers(a, b)
    return (n.float ?? 0) + n.sales + n.cin - n.cout
}

function drawer(): Drawer {
    const u = me()
    const [from, to] = businessDay()
    const n = drawerNumbers(from, to)
    const moves = all<CashMove>(`SELECT id, at, employee_name AS employeeName, kind, cents, reason
                                 FROM cash_moves WHERE at>=? AND at<? ORDER BY at DESC, id DESC`, from, to)
    const counts = all<CashCount>(`SELECT id, at, employee_name AS employeeName, counted_cents AS countedCents,
                                          expected_cents AS expectedCents, counted_cents - expected_cents AS diffCents, note
                                   FROM cash_counts WHERE at>=? AND at<? ${u.isAdmin ? '' : 'AND employee_id=?'}
                                   ORDER BY at DESC, id DESC`, ...(u.isAdmin ? [from, to] : [from, to, u.id]))
    if (!u.isAdmin) for (const c of counts) c.expectedCents = c.diffCents = null
    return {
        from, to, floatCents: n.float, cashInCents: n.cin, cashOutCents: n.cout, moves, counts,
        cashSalesCents: u.isAdmin ? n.sales : null,
        expectedCents: u.isAdmin ? (n.float ?? 0) + n.sales + n.cin - n.cout : null
    }
}

async function summary(): Promise<DaySummary> {
    const [from, to] = businessDay()
    const report = await runReport(from, to)
    const open = one<{ n: number; c: number }>("SELECT COUNT(*) n, COALESCE(SUM(total_cents),0) c FROM orders WHERE status='OPEN'")!
    return {from, to, report, drawer: drawer(), open: {count: open.n, cents: open.c}}
}


function checkMethod(method: unknown): asserts method is 'CASH' | 'CARD' {
    if (method !== 'CASH' && method !== 'CARD') throw new Error('Choose cash or card')
    if (method === 'CARD' && getSettings().cardEnabled !== '1') throw new Error('Card payments are turned off')
}

/**
 * A payment changes the "most used" ranking a little. Rebuilding it costs tens of milliseconds on a big database,
 * so it happens at most every 10 minutes, after the reply was sent, never while someone opens a table.
 */
function refreshTop(): void {
    topDirty = true
    if (topCache && now() - topCache.at < TOP_REFRESH_MS) return
    setImmediate(() => {
        try {
            if (topDirty) computeTop(new Date().toDateString())
        } catch { /* database closing */
        }
    })
}
