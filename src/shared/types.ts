/** An item that was added more than this long ago counts as served: removing it is recorded as a void. */
export const VOID_GRACE_MS = 120_000

/** Amount charged for a subtotal with a discount in %, rounded to the cent like the core does. */
export const applyDiscount = (subtotal: number, pct: number): number => subtotal - Math.round((subtotal * pct) / 100)

/** How many units of a line can still be taken off without a void: those added in the last VOID_GRACE_MS. */
export const freshUnits = (it: { qty: number; lastAddedAt: number; freshQty: number }, now = Date.now()): number =>
    now - it.lastAddedAt <= VOID_GRACE_MS ? Math.max(0, Math.min(it.freshQty, it.qty)) : 0

export interface User {
    id: number;
    name: string;
    isAdmin: number
}

export interface Employee {
    id: number;
    name: string;
    isAdmin: number;
    active: number;
    hasPin: number
}

export interface Category {
    id: number;
    name: string;
    active: number
}

/** What the order screen sees. Never contains the buy price. */
export interface Product {
    id: number;
    categoryId: number;
    name: string;
    priceCents: number;
    active: number
}

/** Admin only (Settings -> Menu). */
export interface AdminProduct extends Product {
    costCents: number;
    quantity: number
    /** 1 = selling is blocked at 0 and the quantity is shown on the order screen */
    trackStock: number
}

export interface TableRow {
    id: number;
    name: string
    orderId: number | null;
    openedAt: number | null;
    totalCents: number | null;
    employeeName: string | null
}

export type TableRef = Pick<TableRow, 'id' | 'name'>

export interface OrderItem {
    id: number;
    productId: number | null;
    name: string;
    priceCents: number;
    qty: number;
    /** e.g. "oat milk"; a line with a note never gets units of the same product added to it */
    note: string | null
    /** when the line was created */
    addedAt: number
    /** when units were last added to the line, and how many in a row (see freshUnits) */
    lastAddedAt: number
    freshQty: number
}

export interface Order {
    id: number;
    tableId: number;
    tableName: string
    employeeId: number | null;
    employeeName: string | null
    status: 'OPEN' | 'PAID' | 'CANCELLED'
    openedAt: number;
    closedAt: number | null;
    /** amount charged: subtotal minus the discount */
    totalCents: number
    /** sum of the lines before the discount */
    subtotalCents: number
    discountPct: number
    discountReason: string | null
    discountBy: string | null
    items: OrderItem[]
    payment: { method: 'CASH' | 'CARD'; paidAt: number; employeeName: string | null } | null
    /** Buy-price total of the lines. Only filled in for admins. */
    costCents?: number
}

export interface HistoryRow {
    id: number;
    subtotalCents?: number
    discountPct?: number
    tableName: string;
    employeeName: string | null;
    paidBy: string | null
    openedAt: number;
    closedAt: number;
    totalCents: number;
    method: 'CASH' | 'CARD'
    /** null for staff */
    profitCents: number | null
}

export type SettingKey =
    | 'cafeName' | 'address' | 'currency' | 'footer' | 'language' | 'layout' | 'cardEnabled'
    | 'printMode' | 'printerName' | 'silentPrint' | 'escposTarget' | 'paperChars' | 'keyboardShortcuts' | 'adminIdleMin' | 'uiScale'
    | 'staffMaxDiscount' | 'lowStockAt' | 'dayStartHour'
export type Settings = Record<SettingKey, string>

export interface Report {
    orders: number;
    revenue: number;
    cost: number;
    profit: number;
    cash: number;
    card: number
    itemsSold: number;
    avg: number;
    avgDurationMs: number
    /** units sold that have no buy price set (their profit is overstated) */
    uncosted: number
    top: { name: string; qty: number; cents: number; profit: number }[]
    employees: { name: string; orders: number; cents: number }[]
    /** products with stock tracking on */
    inventory: { name: string; quantity: number }[]
    voids: { count: number; cents: number }
    /** paid orders an admin deleted in this period (recorded in the audit log) */
    deleted: { count: number; cents: number }
    /** paid orders with a discount, and how much was taken off */
    discounts: { count: number; cents: number }
    /** paid orders and revenue per hour of the day (local time), only hours with sales */
    byHour: { hour: number; orders: number; cents: number }[]
}

export interface MenuData {
    version: number;
    categories: Category[];
    products: Product[]
}

/** [productId, quantity left] for every active product with stock tracking on */
export type StockList = [number, number][]

export interface Workspace {
    order: Order | null;
    top: Product[];
    menu: MenuData | null
    stock: StockList
}

export interface LoginResult {
    user: User;
    tables: TableRow[]
    /** an admin without a PIN must choose one before anything else */
    mustSetPin: boolean
}

export interface SplitResult {
    /** the new, paid order holding the selected units */
    paid: Order
    /** what is left on the table */
    rest: Order
}

/** saveEmployee answer: undefined = someone else was edited; otherwise the logged-in employee's new state. */
export type SelfChange = { user: User | null } | undefined

export interface HistoryPage {
    rows: HistoryRow[];
    total: number
}

export interface BootData {
    settings: Settings;
    employees: Employee[]
}

export interface MoveResult {
    tableId: number;
    tableName: string;
    merged: boolean
}

// ---------- cash drawer ----------
export interface CashMove {
    id: number
    at: number
    employeeName: string | null
    /** float = starting cash for the day (the latest one counts); in/out = cash put in or taken out */
    kind: 'float' | 'in' | 'out'
    cents: number
    reason: string
}

export interface CashCount {
    id: number
    at: number
    employeeName: string | null
    countedCents: number
    /** what should have been in the drawer at that moment; null for staff (they count blind) */
    expectedCents: number | null
    diffCents: number | null
    note: string
}

export interface Drawer {
    /** business day shown */
    from: number
    to: number
    floatCents: number | null
    cashInCents: number
    cashOutCents: number
    moves: CashMove[]
    counts: CashCount[]
    /** admins only (staff count without seeing what is expected) */
    cashSalesCents: number | null
    expectedCents: number | null
}

export interface DaySummary {
    from: number
    to: number
    report: Report
    drawer: Drawer
    /** orders still open right now */
    open: { count: number; cents: number }
}

export interface Alerts {
    /** tracked products at or below Settings → low stock level */
    lowStock: { name: string; quantity: number }[]
}
