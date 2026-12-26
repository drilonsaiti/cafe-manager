import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {existsSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {dataDir, electronMock} from './setup'

vi.mock('electron', () => electronMock)
const fsState = vi.hoisted(() => ({failCopy: false}))
vi.mock('node:fs', async (orig) => {
    const real = await orig<typeof import('node:fs')>()
    return {
        ...real, default: real,
        copyFileSync: (...a: Parameters<typeof real.copyFileSync>) => {
            if (fsState.failCopy) throw new Error('EBUSY: file is locked')
            return real.copyFileSync(...a)
        }
    }
})
// The reports worker thread is replaced by the same functions running on the test connection.
vi.mock('../src/main/reportsClient', async () => {
    const db = await import('../src/main/db')
    const r = await import('../src/main/reports')
    return {
        runReport: async (f: number, t: number) => r.buildReport(db.db, f, t),
        runCsv: async (f: number, t: number, out: string) => r.writeCsv(db.db, f, t, out),
        shutdownReports: async () => undefined
    }
})

const dbm = await import('../src/main/db')
const {api, checkBackupFile} = await import('../src/main/api')
const sec = await import('../src/main/security')
const {buildReport, csvCell, writeCsv} = await import('../src/main/reports')
const {initPinKey} = await import('../src/main/pinKey')
const {printRows} = await import('../src/main/print')
const {CHANNELS} = await import('../src/shared/channels')
const {VOID_GRACE_MS} = await import('../src/shared/types')

const T0 = new Date(2026, 5, 1, 12, 0, 0).getTime()
let clock = T0
const at = (ms: number): void => {
    clock = ms
    vi.setSystemTime(ms)
}
const later = (ms: number): void => at(clock + ms)

let file = ''
let n = 0
beforeEach(async () => {
    vi.useFakeTimers({toFake: ['Date']})
    at(T0)
    file = join(dataDir, `t${n++}.db`)
    dbm.openDb(file)
    dbm.invalidateSettings()
    // a known admin (with PIN) and a staff member
    sec.setSession(null)
    dbm.run("UPDATE employees SET name='Boss', pin_hash=? WHERE id=1", await sec.hashPin('123456'))
    dbm.run("INSERT INTO employees(id, name, is_admin) VALUES (2, 'Ana', 0)")
})
afterEach(() => {
    sec.setSession(null)
    dbm.closeDb()
    vi.useRealTimers()
})

const asAdmin = () => sec.setSession({id: 1, name: 'Boss', isAdmin: 1})
/** Admin who just re-entered the PIN (dangerous actions allowed for 2 minutes). */
const asConfirmedAdmin = () => {
    asAdmin()
    sec.markPinConfirmed()
}
const asStaff = () => sec.setSession({id: 2, name: 'Ana', isAdmin: 0})
const pid = (name: string): number => dbm.one<{ id: number }>('SELECT id FROM products WHERE name=?', name)!.id
const voidRows = () => dbm.all<{ qty: number; employee_name: string; order_id: number }>('SELECT qty, employee_name, order_id FROM voids')
const qty = (name: string): number => dbm.one<{ quantity: number }>('SELECT quantity FROM products WHERE name=?', name)!.quantity

describe('database upgrade', () => {
    it('creates the current schema on a new database and can run again', () => {
        expect(dbm.db.pragma('user_version', {simple: true})).toBe(7)
        expect(() => dbm.migrate()).not.toThrow()
    })

    it('recovers when a previous upgrade stopped half-way (column exists, version not saved)', () => {
        dbm.db.pragma('user_version = 3')
        dbm.db.exec('DROP TABLE audit_log; DROP TABLE login_fails')
        expect(() => dbm.migrate()).not.toThrow()
        expect(dbm.db.pragma('user_version', {simple: true})).toBe(7)
        expect(dbm.one("SELECT 1 FROM sqlite_master WHERE name='audit_log'")).toBeTruthy()
    })

    it('upgrades a version 4 database without blocking sales', () => {
        dbm.db.exec('UPDATE products SET quantity = 0')
        dbm.db.pragma('user_version = 4')
        dbm.migrate()
        asStaff()
        expect(api.addItem(1, pid('Espresso'))!.items[0].qty).toBe(1)
    })
})

describe('stock', () => {
    it('never blocks a product that does not track stock', () => {
        asStaff()
        for (let i = 0; i < 25; i++) api.addItem(1, pid('Water'))
        expect(api.getTableOrder(1)!.items[0].qty).toBe(25)
    })

    it('blocks tracked products at 0, also through the + button, and gives units back on removal', () => {
        asAdmin()
        const p = api.listProducts().find((x) => x.name === 'Fanta')!
        api.saveProduct({...p, quantity: 2, trackStock: true, active: true})
        asStaff()
        const o = api.addItem(1, p.id)!
        api.changeQty(o.items[0].id, 1)
        expect(qty('Fanta')).toBe(0)
        expect(() => api.changeQty(o.items[0].id, 1)).toThrow('Product out of stock')
        expect(() => api.addItem(2, p.id)).toThrow('Product out of stock')
        expect(api.getStock()).toContainEqual([p.id, 0])
        api.removeItem(o.items[0].id)
        expect(qty('Fanta')).toBe(2)
    })
})

describe('voids', () => {
    it('removing a just-added item is silent, a served one is a void', () => {
        asStaff()
        let o = api.addItem(1, pid('Espresso'))!
        o = api.addItem(1, pid('Espresso'))!
        api.changeQty(o.items[0].id, -1)
        expect(voidRows()).toHaveLength(0)
        later(VOID_GRACE_MS + 1000)
        api.removeItem(o.items[0].id)
        expect(voidRows()).toEqual([expect.objectContaining({qty: 1, employee_name: 'Ana'})])
    })

    it('a unit added to an old line can be taken back without a void', () => {
        asStaff()
        let o = api.addItem(1, pid('Espresso'))!
        later(10 * 60_000)
        o = api.changeQty(o.items[0].id, 1)! // a new unit on a line created 10 minutes ago
        api.changeQty(o.items[0].id, -1)
        expect(voidRows()).toHaveLength(0)
        // removing the line now: the old unit is served -> exactly one void
        api.removeItem(o.items[0].id)
        expect(voidRows()).toEqual([expect.objectContaining({qty: 1})])
    })
})

describe('deleting orders', () => {
    it('an open order with served items is cancelled and its voids are recorded and kept', () => {
        asStaff()
        const o = api.addItem(1, pid('Espresso'))!
        api.addItem(1, pid('Espresso'))
        later(VOID_GRACE_MS + 1000)
        const line = api.addItem(1, pid('Water'))!.items.find((i) => i.name === 'Water')!
        api.changeQty(line.id, 1)
        later(VOID_GRACE_MS + 1000)
        api.removeItem(line.id) // 2 waters voided first
        api.addItem(1, pid('Cappuccino')) // fresh, not served
        api.deleteOrder(o.id)
        expect(voidRows().map((v) => v.qty).sort()).toEqual([2, 2])
        expect(dbm.one<{ status: string }>('SELECT status FROM orders WHERE id=?', o.id)!.status).toBe('CANCELLED')
        expect(api.getTableOrder(1)).toBeNull()
    })

    it('an open order with nothing served disappears without a trace', () => {
        asStaff()
        const o = api.addItem(1, pid('Espresso'))!
        api.deleteOrder(o.id)
        expect(dbm.one('SELECT 1 FROM orders WHERE id=?', o.id)).toBeUndefined()
        expect(voidRows()).toHaveLength(0)
    })

    it('only an admin deletes a paid order, and it shows in the audit log and the report', () => {
        asStaff()
        const o = api.addItem(1, pid('Heineken'))!
        api.payOrder(o.id, 'CASH')
        expect(() => api.deleteOrder(o.id)).toThrow('Only an admin')
        asAdmin()
        expect(() => api.deleteOrder(o.id)).toThrow(sec.PIN_NEEDED)
        sec.markPinConfirmed()
        api.deleteOrder(o.id)
        const r = buildReport(dbm.db, T0 - 864e5, T0 + 864e5)
        expect(r.deleted).toEqual({count: 1, cents: 250})
        expect(r.revenue).toBe(0)
    })
})

describe('payments', () => {
    it('split bill pays the chosen units and leaves the rest on the table', () => {
        asStaff()
        let o = api.addItem(3, pid('Espresso'))!
        o = api.addItem(3, pid('Espresso'))!
        o = api.addItem(3, pid('Coca-Cola'))!
        const esp = o.items.find((i) => i.name === 'Espresso')!
        const r = api.payItems(o.id, 'CASH', [[esp.id, 1]])
        expect(r.paid.totalCents).toBe(100)
        expect(r.paid.status).toBe('PAID')
        expect(r.rest.totalCents).toBe(250)
        expect(api.getTableOrder(3)!.id).toBe(o.id)
        const all = api.payItems(o.id, 'CARD', r.rest.items.map((i) => [i.id, i.qty]))
        expect(all.paid.status).toBe('PAID')
        expect(api.getTableOrder(3)).toBeNull()
        const rep = buildReport(dbm.db, T0 - 864e5, T0 + 864e5)
        expect(rep.revenue).toBe(350)
        expect(rep.orders).toBe(2)
    })

    it('refuses to split more than is on the order', () => {
        asStaff()
        const o = api.addItem(3, pid('Espresso'))!
        expect(() => api.payItems(o.id, 'CASH', [[o.items[0].id, 5]])).toThrow('Item not found')
    })

    it('reset saves a backup first and is written to the audit log', async () => {
        asAdmin()
        await expect(api.resetBusinessData('DELETE ALL DATA')).rejects.toThrow(sec.PIN_NEEDED)
        sec.markPinConfirmed()
        await api.resetBusinessData('DELETE ALL DATA')
        expect(readdirSync(join(dataDir, 'backups')).some((f) => f.startsWith('before-reset-'))).toBe(true)
        expect(dbm.one("SELECT 1 FROM audit_log WHERE action='business-data-reset'")).toBeTruthy()
    })
})

describe('employees and login', () => {
    it('an admin cannot be saved without a PIN', async () => {
        asConfirmedAdmin()
        await expect(api.saveEmployee({name: 'New boss', isAdmin: true, active: true})).rejects.toThrow('An admin PIN must be 6 to 8 digits')
        await expect(api.saveEmployee({name: 'New boss', isAdmin: true, active: true, pin: '4321'})).rejects.toThrow('An admin PIN must be 6 to 8 digits')
        await expect(api.saveEmployee({id: 1, name: 'Boss', isAdmin: true, active: true, pin: null})).rejects.toThrow('An admin needs a PIN')
        await expect(api.saveEmployee({name: 'New boss', isAdmin: true, active: true, pin: '432109'})).resolves.toBeUndefined()
        // promoting a staff member needs a new admin-length PIN in the same save
        await expect(api.saveEmployee({id: 2, name: 'Ana', isAdmin: true, active: true})).rejects.toThrow('6 to 8 digits')
    })

    it('an admin without a PIN must set one before doing anything else', async () => {
        dbm.run('UPDATE employees SET pin_hash=NULL WHERE id=1')
        const r = await api.login(1, '')
        expect(r.mustSetPin).toBe(true)
        expect(() => sec.authorize('report')).toThrow('Set your PIN first')
        await expect(api.setOwnPin('2468')).rejects.toThrow('6 to 8 digits')
        await api.setOwnPin('246813')
        expect(() => sec.authorize('report')).not.toThrow()
    })

    it('demoting yourself updates the session at once', async () => {
        asConfirmedAdmin()
        await api.saveEmployee({name: 'Second', isAdmin: true, active: true, pin: '111111'})
        asConfirmedAdmin()
        const r = await api.saveEmployee({id: 1, name: 'Boss', isAdmin: false, active: true})
        expect(r).toEqual({user: {id: 1, name: 'Boss', isAdmin: 0}})
        expect(() => sec.authorize('report')).toThrow('Only an admin')
    })

    it('wrong PINs lock the employee, and the lock survives a restart', async () => {
        for (let i = 0; i < 5; i++) await expect(api.login(1, '0000')).rejects.toThrow('Wrong PIN')
        dbm.closeDb()
        dbm.openDb(file) // "restart"
        await expect(api.login(1, '123456')).rejects.toThrow(/Too many wrong PINs/)
        later(31_000)
        await expect(api.login(1, '123456')).resolves.toMatchObject({mustSetPin: false})
    })

    it('an idle admin session ends by itself, staff sessions do not', async () => {
        await api.login(1, '123456')
        sec.authorize('report', clock + 60_000)
        expect(() => sec.authorize('report', clock + 60_000 + 6 * 60_000)).toThrow('Session expired')
        asStaff()
        expect(() => sec.authorize('listTables', clock + 3 * 3600_000)).not.toThrow()
    })
})

describe('security helpers', () => {
    it('only accepts the exact app page', () => {
        sec.setAppUrl('file:///C:/Program%20Files/Cafe/resources/app.asar/out/renderer/index.html')
        expect(sec.isAppUrl('file:///C:/Program%20Files/Cafe/resources/app.asar/out/renderer/index.html#x')).toBe(true)
        expect(sec.isAppUrl('file:///C:/Users/x/Downloads/out/renderer/index.html')).toBe(false)
        sec.setAppUrl('http://localhost:5173/')
        expect(sec.isAppUrl('http://localhost:5173/index.html')).toBe(true)
        expect(sec.isAppUrl('http://localhost:5174/')).toBe(false)
    })

    it('printer shares must be on this PC', () => {
        asAdmin()
        expect(() => api.saveSettings({escposTarget: '\\\\evil.example.com\\share'})).toThrow('Printer address looks wrong')
        expect(() => api.saveSettings({escposTarget: '\\\\localhost\\POS80'})).not.toThrow()
        expect(() => api.saveSettings({escposTarget: '192.168.1.50:9100'})).not.toThrow()
    })

    it('removes control characters from names', () => {
        expect(sec.text('Esp\u001b@resso\nlarge', 'Name')).toBe('Esp @resso large')
    })
})

describe('CSV export', () => {
    it('keeps negative numbers numeric and neutralises formulas in text', () => {
        expect(csvCell(-0.5)).toBe('-0,50')
        expect(csvCell(12)).toBe('12')
        expect(csvCell('-5 Table')).toBe(`"'-5 Table"`)
        expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`)
    })

    it('writes every paid order with cost and profit', () => {
        asAdmin()
        const w = api.listProducts().find((p) => p.name === 'Water')!
        api.saveProduct({...w, trackStock: !!w.trackStock, costCents: 150, active: true})
        asStaff()
        const o = api.addItem(1, pid('Water'))!
        api.payOrder(o.id, 'CASH')
        const out = join(dataDir, 'export.csv')
        expect(writeCsv(dbm.db, T0 - 864e5, T0 + 864e5, out)).toBe(1)
        const line = readFileSync(out, 'utf8').trim().split('\r\n')[1].split(';')
        expect(line.slice(9, 12)).toEqual(['1', '1,50', '-0,50']) // total, cost, profit: same columns as before
        expect(line.slice(12)).toEqual(['0', '0']) // discount % and amount, added at the end
    })
})

describe('restore', () => {
    it('rejects foreign files and keeps working when the copy fails', async () => {
        expect(() => checkBackupFile(join(dataDir, 'nope.db'))).toThrow('not a valid')
        asConfirmedAdmin()
        const good = join(dataDir, 'good-backup.db')
        await dbm.makeBackup(good)
        electronMock.dialog.showOpenDialog.mockResolvedValueOnce({canceled: false, filePaths: [good]})
        electronMock.dialog.showMessageBox.mockResolvedValueOnce({response: 1})
        fsState.failCopy = true
        try {
            await expect(api.restoreBackup()).rejects.toThrow('Nothing was changed')
        } finally {
            fsState.failCopy = false
        }
        // the database was reopened: the till keeps working
        asStaff()
        expect(api.addItem(1, pid('Water'))).toBeTruthy()
        expect(electronMock.app.relaunch).not.toHaveBeenCalled()
        rmSync(good)
        expect(existsSync(good)).toBe(false)
    })
})

describe('audit round 2: PINs', () => {
    it('200 guesses sent at the same time still stop at the lockout', async () => {
        const guesses = Array.from({length: 200}, (_, i) => String(100000 + i))
        const res = await Promise.allSettled(guesses.map((g) => api.login(1, g)))
        const checked = res.filter((r) => r.status === 'rejected' && /Wrong PIN/.test(String(r.reason))).length
        expect(checked).toBeLessThanOrEqual(5)
        expect(res.filter((r) => r.status === 'rejected' && /Too many/.test(String(r.reason))).length).toBeGreaterThanOrEqual(195)
    })

    it('the PIN re-entry prompt is protected the same way', async () => {
        asAdmin()
        const res = await Promise.allSettled(Array.from({length: 50}, (_, i) => api.confirmPin(String(200000 + i))))
        expect(res.filter((r) => r.status === 'rejected' && /Wrong PIN/.test(String(r.reason))).length).toBeLessThanOrEqual(5)
    })

    it('an admin whose PIN is shorter than 6 digits must choose a new one', async () => {
        dbm.run('UPDATE employees SET pin_hash=? WHERE id=1', await sec.hashPin('1234'))
        expect((await api.login(1, '1234')).mustSetPin).toBe(true)
        expect(() => sec.authorize('listTables')).toThrow('Set your PIN first')
        // staff keep 4-digit PINs
        dbm.run('UPDATE employees SET pin_hash=? WHERE id=2', await sec.hashPin('4321'))
        expect((await api.login(2, '4321')).mustSetPin).toBe(false)
    })

    it('changing your own PIN later needs the current one', async () => {
        await api.login(1, '123456')
        await expect(api.setOwnPin('654321')).rejects.toThrow('Wrong PIN')
        await expect(api.setOwnPin('654321', '000000')).rejects.toThrow('Wrong PIN')
        await api.setOwnPin('654321', '123456')
        await expect(api.login(1, '654321')).resolves.toBeTruthy()
    })

    it('dangerous actions need the PIN typed again, valid for 2 minutes', async () => {
        await api.login(1, '123456')
        await expect(api.backupNow()).rejects.toThrow(sec.PIN_NEEDED)
        await expect(api.restoreBackup()).rejects.toThrow(sec.PIN_NEEDED)
        await expect(api.saveEmployee({id: 2, name: 'Ana', isAdmin: false, active: true, pin: '9999'})).rejects.toThrow(sec.PIN_NEEDED)
        // a harmless edit (rename) needs no PIN
        await expect(api.saveEmployee({id: 2, name: 'Ana B', isAdmin: false, active: true})).resolves.toBeUndefined()
        await expect(api.confirmPin('000000')).rejects.toThrow('Wrong PIN')
        await api.confirmPin('123456')
        await expect(api.saveEmployee({id: 2, name: 'Ana', isAdmin: false, active: true, pin: '9999'})).resolves.toBeUndefined()
        later(2 * 60_000 + 1000)
        await expect(api.backupNow()).rejects.toThrow(sec.PIN_NEEDED)
    })
})

describe('audit round 2: PIN key kept by Windows', () => {
    // stands in for Electron safeStorage (DPAPI): only "this PC" can decrypt
    const store = (pc: string) => ({
        isEncryptionAvailable: () => true,
        encryptString: (x: string) => Buffer.from(`${pc}:${x}`),
        decryptString: (b: Buffer) => {
            const [who, x] = b.toString().split(':')
            if (who !== pc) throw new Error('cannot decrypt on another PC')
            return x
        }
    })
    afterEach(() => sec.setPepper(null))

    it('PINs made with the key cannot be checked without it, and old PINs are upgraded at login', async () => {
        const key = join(dataDir, `pin-${n}.key`)
        expect(initPinKey(key, store('pc1'))).toBe('created')
        const h = await sec.hashPin('135790')
        expect(h.startsWith('scrypt2$')).toBe(true)
        expect((await sec.verifyPin(h, '135790')).ok).toBe(true)
        sec.setPepper(null) // a copied database without this PC's key
        expect((await sec.verifyPin(h, '135790')).ok).toBe(false)
        // the admin's older plain hash becomes a keyed one on the next login
        expect(initPinKey(key, store('pc1'))).toBe('ok')
        await api.login(1, '123456')
        expect(dbm.one<{ pin_hash: string }>('SELECT pin_hash FROM employees WHERE id=1')!.pin_hash.startsWith('scrypt2$')).toBe(true)
    })

    it('on another PC the PINs are reset and chosen again at the next login', async () => {
        const key = join(dataDir, `pin2-${n}.key`)
        initPinKey(key, store('pc1'))
        dbm.run('UPDATE employees SET pin_hash=? WHERE id IN (1,2)', await sec.hashPin('246802'))
        expect(initPinKey(key, store('pc2'))).toBe('reset') // restored on a new PC: key file unreadable
        expect(dbm.one("SELECT 1 FROM audit_log WHERE action='pins-reset'")).toBeTruthy()
        const emp = api.getBootData().employees.find((e) => e.id === 2)!
        expect(emp.hasPin).toBeFalsy()
        expect((await api.login(2, '')).mustSetPin).toBe(true)
        await api.setOwnPin('1357')
        expect((await api.login(2, '1357')).mustSetPin).toBe(false)
    })
})

describe('audit round 2: settings and data', () => {
    it('a printer share on another PC is refused even when it comes from the database', async () => {
        dbm.run("INSERT INTO settings(key, value) VALUES ('escposTarget', ?), ('printMode', 'escpos') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            '\\\\evil.example.com\\share')
        dbm.invalidateSettings()
        const s = dbm.getSettings()
        expect(s.escposTarget).toBe('') // falls back to the default
        await expect(printRows([{t: 'text', a: 'x'}], {...s, escposTarget: '\\\\evil.example.com\\share'})).rejects.toThrow('Printer address looks wrong')
    })

    it('reset leaves no readable trace of the deleted orders in the database file', async () => {
        dbm.run("UPDATE products SET name='ZZSECRETDRINKZZ' WHERE name='Water'")
        asStaff()
        for (let i = 0; i < 20; i++) {
            const o = api.addItem(1 + (i % 5), pid('ZZSECRETDRINKZZ'))!
            api.payOrder(o.id, 'CASH')
        }
        dbm.run("UPDATE products SET name='Water' WHERE name='ZZSECRETDRINKZZ'")
        asConfirmedAdmin()
        await api.resetBusinessData('DELETE ALL DATA')
        const bytes = Buffer.concat([readFileSync(file), existsSync(file + '-wal') ? readFileSync(file + '-wal') : Buffer.alloc(0)])
        expect(bytes.includes('ZZSECRETDRINKZZ')).toBe(false)
    })

    it('backups are written under a temporary name and renamed', async () => {
        const dest = join(dataDir, `atomic-${n}.db`)
        writeFileSync(dest + '.partial', 'left over from a crash')
        await dbm.makeBackup(dest)
        expect(existsSync(dest)).toBe(true)
        expect(existsSync(dest + '.partial')).toBe(false)
        expect(() => checkBackupFile(dest)).not.toThrow()
    })

    it('restored files cannot run functions from their table definitions', () => {
        expect(dbm.db.pragma('trusted_schema', {simple: true})).toBe(0)
        expect(dbm.db.pragma('secure_delete', {simple: true})).toBe(2) // FAST
    })
})

describe('audit round 2: performance and hardening', () => {
    it('order lines and voids are found by index', () => {
        const plan = (sql: string) => (dbm.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(1) as { detail: string }[]).map((r) => r.detail).join(' ')
        expect(plan('SELECT 1 FROM voids WHERE order_id=? LIMIT 1')).toContain('idx_voids_order')
        expect(plan('SELECT product_id, qty FROM order_items WHERE order_id=?')).toContain('COVERING INDEX idx_items_order_prod')
    })

    it('"most used" is rebuilt at most every 10 minutes after payments', async () => {
        asStaff()
        api.getTableWorkspace(1) // builds the ranking
        for (let i = 0; i < 3; i++) {
            const o = api.addItem(2, pid('Heineken'))!
            api.payOrder(o.id, 'CASH')
        }
        await new Promise((r) => setImmediate(r))
        expect(api.getTableWorkspace(1).top[0].name).not.toBe('Heineken') // not yet rebuilt
        later(10 * 60_000 + 1000)
        api.getTableWorkspace(1) // stale: schedules a rebuild after this reply
        await new Promise((r) => setImmediate(r))
        expect(api.getTableWorkspace(1).top[0].name).toBe('Heineken')
    })

    it('the window can call exactly the core functions, nothing else', () => {
        expect([...CHANNELS].sort()).toEqual(Object.keys(api).sort())
    })
})
