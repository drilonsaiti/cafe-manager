/**
 * Real-life stories from the café, run against the app core: 10 guests, 10 owners, 10 employees.
 * Each test reads as the situation it checks.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {join} from 'node:path'
import {dataDir, electronMock} from './setup'

vi.mock('electron', () => electronMock)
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
const {api} = await import('../src/main/api')
const sec = await import('../src/main/security')
const {buildReport} = await import('../src/main/reports')
const {orderRows, daySummaryRows} = await import('../src/main/print')
const {VOID_GRACE_MS} = await import('../src/shared/types')

const at = (y: number, mo: number, d: number, h: number, mi = 0): void => {
    vi.setSystemTime(new Date(y, mo - 1, d, h, mi).getTime())
}
const later = (ms: number): void => {
    vi.setSystemTime(Date.now() + ms)
}

let n = 0
beforeEach(async () => {
    vi.useFakeTimers({toFake: ['Date']})
    at(2026, 6, 12, 12)
    dbm.openDb(join(dataDir, `s${n++}.db`))
    dbm.invalidateSettings()
    sec.setSession(null)
    dbm.run("UPDATE employees SET name='Owner', pin_hash=? WHERE id=1", await sec.hashPin('123456'))
    for (const [id, name] of [[2, 'Ana'], [3, 'Besa'], [4, 'Marko']] as const)
        dbm.run('INSERT INTO employees(id, name, is_admin) VALUES (?, ?, 0)', id, name)
})
afterEach(() => {
    sec.setSession(null)
    dbm.closeDb()
    vi.useRealTimers()
})

const owner = () => sec.setSession({id: 1, name: 'Owner', isAdmin: 1})
const staff = (id: 2 | 3 | 4 = 2) => sec.setSession({id, name: ({2: 'Ana', 3: 'Besa', 4: 'Marko'})[id], isAdmin: 0})
const pid = (name: string): number => dbm.one<{ id: number }>('SELECT id FROM products WHERE name=?', name)!.id
const set = (k: string, v: string) => {
    const was = sec.sessionUser()
    owner()
    api.saveSettings({[k]: v})
    sec.setSession(was)
}
const add = (table: number, ...names: string[]) => {
    let o = null
    for (const x of names) o = api.addItem(table, pid(x))
    return o!
}
const line = (o: { items: { name: string; note: string | null; id: number; qty: number }[] }, name: string, note: string | null = null) =>
    o.items.find((i) => i.name === name && i.note === note)!
const day = (h = 0) => {
    const d = new Date()
    const a = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime()
    return [a, a + 864e5] as const
}

// ======================================================================================================
describe('10 guests', () => {
    it('1. two friends pay their own drinks; the oat-milk note is on the receipt', () => {
        staff()
        let o = add(1, 'Espresso', 'Cappuccino')
        o = api.setItemNote(line(o, 'Cappuccino').id, 'oat milk')!
        const r = api.payItems(o.id, 'CASH', [[line(o, 'Espresso').id, 1]])
        expect(r.paid.totalCents).toBe(100)
        const rest = api.payOrder(r.rest.id, 'CARD')
        expect(rest.totalCents).toBe(150)
        const rows = orderRows(rest, dbm.getSettings())
        expect(rows.some((x) => x.a?.includes('oat milk'))).toBe(true)
        expect(api.getTableOrder(1)).toBeNull()
    })

    it('2. a regular gets 10 % off two cappuccinos', () => {
        set('staffMaxDiscount', '10')
        staff()
        let o = add(2, 'Cappuccino', 'Cappuccino')
        o = api.setDiscount(o.id, 10, 'regular')!
        expect(o.subtotalCents).toBe(300)
        expect(o.totalCents).toBe(270)
        const paid = api.payOrder(o.id, 'CASH')
        expect(paid.totalCents).toBe(270)
        const rows = orderRows(paid, dbm.getSettings())
        expect(rows.find((x) => x.a?.startsWith('Discount 10%'))?.b).toBe('-€0.30')
    })

    it('3. a birthday group splits the bill and both halves keep the 20 % discount', () => {
        owner()
        let o = add(3, 'Heineken', 'Heineken', 'Coca-Cola', 'Coca-Cola')
        o = api.setDiscount(o.id, 20, 'birthday')!
        expect(o.totalCents).toBe(640) // 800 - 20 %
        const beer = line(o, 'Heineken')
        const r = api.payItems(o.id, 'CASH', [[beer.id, 2]])
        expect(r.paid.totalCents).toBe(400) // 500 - 20 %
        expect(r.rest.totalCents).toBe(240) // 300 - 20 %
        const last = api.payOrder(r.rest.id, 'CARD')
        expect(r.paid.totalCents + last.totalCents).toBe(640)
    })

    it('4. moving from the terrace to inside keeps the notes and the discount', () => {
        owner()
        let o = add(4, 'Espresso')
        o = api.setItemNote(o.items[0].id, 'decaf')!
        api.setDiscount(o.id, 15, 'staff')
        api.moveOrder(o.id, 9)
        const moved = api.getTableOrder(9)!
        expect(moved.discountPct).toBe(15)
        expect(moved.items[0].note).toBe('decaf')
        expect(moved.totalCents).toBe(85)
    })

    it('5. "no sugar" is added and taken off again; a mistaken drink is removed without a void', () => {
        staff()
        let o = add(5, 'Espresso', 'Water')
        o = api.setItemNote(line(o, 'Espresso').id, 'no sugar')!
        o = api.setItemNote(line(o, 'Espresso', 'no sugar').id, '  ')!
        expect(line(o, 'Espresso').note).toBeNull()
        api.removeItem(line(o, 'Water').id)
        expect(dbm.all('SELECT 1 FROM voids')).toHaveLength(0)
    })

    it('6. two espressos, one decaf: the decaf stays its own line, the next espresso goes on a plain one', () => {
        staff()
        let o = add(6, 'Espresso')
        o = api.setItemNote(o.items[0].id, 'decaf')!
        o = add(6, 'Espresso')
        expect(o.items).toHaveLength(2)
        expect(o.items.map((i) => [i.qty, i.note])).toEqual([[1, 'decaf'], [1, null]])
        o = add(6, 'Espresso')
        expect(line(o, 'Espresso').qty).toBe(2) // added to the plain line
    })

    it('7. paying €8.50 in cash raises what should be in the drawer by exactly that', () => {
        owner()
        api.setFloat(5000)
        const o = add(7, 'Heineken', 'Heineken', 'Cappuccino', 'Espresso', 'Water')
        expect(o.totalCents).toBe(250 + 250 + 150 + 100 + 100) // €8.50
        api.payOrder(o.id, 'CASH')
        expect(api.getDrawer().expectedCents).toBe(5000 + 850)
    })

    it('8. paying by card does not change the cash drawer', () => {
        owner()
        api.setFloat(5000)
        api.payOrder(add(8, 'Espresso', 'Espresso').id, 'CARD')
        const d = api.getDrawer()
        expect(d.cashSalesCents).toBe(0)
        expect(d.expectedCents).toBe(5000)
    })

    it('9. "on the house": 100 % discount, nothing charged, the gift shows in reports', () => {
        owner()
        const o = api.setDiscount(add(9, 'Cappuccino', 'Cappuccino').id, 100, 'on the house')!
        expect(o.totalCents).toBe(0)
        api.payOrder(o.id, 'CASH')
        const r = buildReport(dbm.db, ...day())
        expect(r.discounts).toEqual({count: 1, cents: 300})
        expect(r.revenue).toBe(0)
    })

    it('10. a late guest at 00:40 belongs to the evening before when the day starts at 05:00', () => {
        set('dayStartHour', '5')
        at(2026, 6, 12, 23, 10)
        staff()
        api.payOrder(add(10, 'Heineken').id, 'CASH')
        at(2026, 6, 13, 0, 40)
        api.payOrder(add(10, 'Heineken').id, 'CASH')
        owner()
        const d = api.getDrawer()
        expect(new Date(d.from).getHours()).toBe(5)
        expect(new Date(d.from).getDate()).toBe(12)
        expect(d.cashSalesCents).toBe(500) // both beers, same business day
    })
})

// ======================================================================================================
describe('10 owners', () => {
    it('1. allows staff 10 % at most; admin can give more; every change is in the audit log', () => {
        set('staffMaxDiscount', '10')
        staff()
        const o = add(1, 'Cappuccino')
        expect(() => api.setDiscount(o.id, 15, 'friend')).toThrow('Staff can give at most 10% discount')
        api.setDiscount(o.id, 10, 'friend')
        owner()
        api.setDiscount(o.id, 50, 'complaint')
        const log = dbm.all<{ detail: string; employee_name: string }>("SELECT detail, employee_name FROM audit_log WHERE action='discount' ORDER BY id")
        expect(log.map((l) => l.employee_name)).toEqual(['Ana', 'Owner'])
        expect(log[1].detail).toContain('10% -> 50% (complaint)')
    })

    it('2. a day in the drawer: €100 float, €12.50 milk, €30 sales, counted €116 = €1.50 short', () => {
        owner()
        api.setFloat(10000)
        api.addCashMove('out', 1250, 'milk from the shop')
        for (let i = 0; i < 12; i++) api.payOrder(add(2, 'Heineken').id, 'CASH')
        const c = api.countCash(11600)
        expect(c).toEqual({expectedCents: 11750, diffCents: -150})
        const d = api.getDrawer()
        expect(d.counts[0].diffCents).toBe(-150)
        expect(d.moves.map((m) => m.kind)).toEqual(['out', 'float'])
    })

    it('3. gets a low-stock alert for beer after two sales', () => {
        owner()
        const p = api.listProducts().find((x) => x.name === 'Heineken')!
        api.saveProduct({...p, trackStock: true, quantity: 6, active: true})
        expect(api.getAlerts().lowStock).toEqual([])
        staff()
        api.payOrder(add(3, 'Heineken', 'Heineken').id, 'CARD')
        owner()
        expect(api.getAlerts().lowStock).toEqual([{name: 'Heineken', quantity: 4}])
    })

    it('4. switches low-stock alerts off', () => {
        owner()
        const p = api.listProducts().find((x) => x.name === 'Fanta')!
        api.saveProduct({...p, trackStock: true, quantity: 1, active: true})
        api.saveSettings({lowStockAt: '0'})
        expect(api.getAlerts().lowStock).toEqual([])
    })

    it('5. a bar open until 3 am: 23:30 and 02:15 are one day, 05:00 is the next', async () => {
        set('dayStartHour', '4')
        staff()
        at(2026, 6, 12, 23, 30)
        api.payOrder(add(5, 'Heineken').id, 'CASH')
        at(2026, 6, 13, 2, 15)
        api.payOrder(add(5, 'Heineken', 'Heineken').id, 'CASH')
        owner()
        expect((await api.daySummary()).report.orders).toBe(2)
        at(2026, 6, 13, 5, 0)
        staff()
        api.payOrder(add(5, 'Espresso').id, 'CASH')
        owner()
        const s = await api.daySummary()
        expect(s.report.orders).toBe(1)
        expect(s.report.revenue).toBe(100)
    })

    it('6. the end-of-day summary lists open tables, removed items and the drawer, and prints', async () => {
        owner()
        api.setFloat(5000)
        const o = add(6, 'Espresso', 'Water')
        later(VOID_GRACE_MS + 1000)
        api.removeItem(line(o, 'Water').id) // served, so a void
        api.payOrder(add(7, 'Cappuccino').id, 'CASH')
        add(8, 'Heineken') // still open
        const s = await api.daySummary()
        expect(s.open).toEqual({count: 2, cents: 350})
        expect(s.report.voids.count).toBe(1)
        expect(s.drawer.expectedCents).toBe(5150)
        const rows = daySummaryRows(s, dbm.getSettings())
        expect(rows.find((r) => r.a === 'Expected')?.b).toBe('€51.50')
        expect(rows.some((r) => r.a?.startsWith('Still open (2)'))).toBe(true)
    })

    it('7. sees the busy hours: two sales at 9, one at 14', () => {
        staff()
        at(2026, 6, 12, 9, 5)
        api.payOrder(add(1, 'Espresso').id, 'CASH')
        at(2026, 6, 12, 9, 40)
        api.payOrder(add(1, 'Espresso').id, 'CASH')
        at(2026, 6, 12, 14, 0)
        api.payOrder(add(1, 'Cappuccino').id, 'CARD')
        const r = buildReport(dbm.db, ...day())
        expect(r.byHour).toEqual([{hour: 9, orders: 2, cents: 200}, {hour: 14, orders: 1, cents: 150}])
    })

    it('8. discounts show in the report total', () => {
        owner()
        api.payOrder(api.setDiscount(add(1, 'Heineken', 'Heineken').id, 10, 'regular')!.id, 'CASH')
        api.payOrder(add(2, 'Heineken').id, 'CASH')
        const r = buildReport(dbm.db, ...day())
        expect(r.discounts).toEqual({count: 1, cents: 50})
        expect(r.revenue).toBe(450 + 250)
    })

    it('9. corrects the starting cash: the latest amount counts', () => {
        owner()
        api.setFloat(10000)
        api.setFloat(12000)
        const d = api.getDrawer()
        expect(d.floatCents).toBe(12000)
        expect(d.expectedCents).toBe(12000)
    })

    it('10. sees staff counts with the difference, and impossible settings are refused', () => {
        owner()
        api.setFloat(2000)
        staff(3)
        api.countCash(1900, 'evening shift')
        owner()
        const c = api.getDrawer().counts[0]
        expect([c.employeeName, c.countedCents, c.expectedCents, c.diffCents]).toEqual(['Besa', 1900, 2000, -100])
        expect(() => api.saveSettings({staffMaxDiscount: '150'})).toThrow('0 to 100')
        expect(() => api.saveSettings({dayStartHour: '9'})).toThrow('0 to 8')
    })
})

// ======================================================================================================
describe('10 employees', () => {
    it('1. without permission a discount is refused with a clear message', () => {
        staff()
        const o = add(1, 'Espresso')
        expect(() => api.setDiscount(o.id, 5, 'friend')).toThrow('Only an admin can give a discount')
    })

    it('2. counts blind: never sees what is expected or the cash sales', () => {
        owner()
        api.setFloat(5000)
        staff()
        api.payOrder(add(2, 'Heineken').id, 'CASH')
        expect(api.countCash(5300)).toEqual({expectedCents: null, diffCents: null})
        const d = api.getDrawer()
        expect(d.expectedCents).toBeNull()
        expect(d.cashSalesCents).toBeNull()
        expect(d.counts[0].expectedCents).toBeNull()
        expect(d.floatCents).toBe(5000) // the starting cash is known to everyone
    })

    it('3. records change from the bank and ice bought from the till; a reason is required', () => {
        staff()
        api.addCashMove('in', 5000, 'change from the bank')
        api.addCashMove('out', 800, 'ice')
        expect(() => api.addCashMove('out', 300, ' ')).toThrow('Reason is required')
        expect(() => api.addCashMove('out', 0, 'nothing')).toThrow('Invalid amount')
        owner()
        const d = api.getDrawer()
        expect([d.cashInCents, d.cashOutCents, d.expectedCents]).toEqual([5000, 800, 4200])
    })

    it('4. cannot open the end-of-day summary or alerts', async () => {
        staff()
        await expect(api.daySummary()).rejects.toThrow('Only an admin')
        expect(() => sec.authorize('getAlerts')).toThrow('Only an admin')
        expect(() => sec.authorize('countCash')).not.toThrow()
    })

    it('5. a note is trimmed and limited to 60 characters', () => {
        staff()
        const o = add(5, 'Cappuccino')
        expect(api.setItemNote(o.items[0].id, '   extra   hot  ')!.items[0].note).toBe('extra hot')
        expect(() => api.setItemNote(o.items[0].id, 'x'.repeat(61))).toThrow('Note is too long')
    })

    it('6. cannot change notes or the discount once the order is paid', () => {
        set('staffMaxDiscount', '10')
        staff()
        const o = add(6, 'Espresso')
        api.payOrder(o.id, 'CASH')
        expect(() => api.setItemNote(o.items[0].id, 'decaf')).toThrow('already closed')
        expect(() => api.setDiscount(o.id, 5, 'late')).toThrow('already closed')
    })

    it('7. after midnight still reopens tonight\'s receipt when the day starts at 05:00 (not at midnight)', () => {
        staff()
        at(2026, 6, 12, 23, 0)
        const o = add(7, 'Heineken')
        api.payOrder(o.id, 'CASH')
        at(2026, 6, 13, 1, 0)
        expect(() => api.getOrder(o.id)).toThrow('Only an admin can open older orders') // day starts at midnight
        set('dayStartHour', '5')
        staff()
        expect(api.getOrder(o.id)!.id).toBe(o.id)
        expect(api.listOrders(0, Date.now() + 1).total).toBe(1)
    })

    it('8. the last bottle sells, the next one is refused, stock shows 0', () => {
        owner()
        const p = api.listProducts().find((x) => x.name === 'Fanta')!
        api.saveProduct({...p, trackStock: true, quantity: 1, active: true})
        staff()
        add(8, 'Fanta')
        expect(() => add(9, 'Fanta')).toThrow('Product out of stock')
        expect(api.getStock()).toContainEqual([p.id, 0])
    })

    it('9. two colleagues count; each sees only their own count', () => {
        staff(2)
        api.countCash(1000)
        staff(3)
        api.countCash(1200)
        expect(api.getDrawer().counts.map((c) => [c.employeeName, c.countedCents])).toEqual([['Besa', 1200]])
        owner()
        expect(api.getDrawer().counts).toHaveLength(2)
    })

    it('10. a discount given by staff can be taken off again, the bill goes back to full price', () => {
        set('staffMaxDiscount', '10')
        staff(4)
        let o = add(10, 'Heineken', 'Heineken')
        o = api.setDiscount(o.id, 10, 'regular')!
        expect(o.totalCents).toBe(450)
        o = api.setDiscount(o.id, 0)!
        expect([o.totalCents, o.discountPct, o.discountReason]).toEqual([500, 0, null])
        expect(api.payOrder(o.id, 'CARD').totalCents).toBe(500)
        expect(dbm.all("SELECT 1 FROM audit_log WHERE action='discount'")).toHaveLength(2)
    })
})
