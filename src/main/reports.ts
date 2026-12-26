import type Database from 'better-sqlite3'
import {closeSync, openSync, writeSync} from 'node:fs'
import type {HistoryRow, Report} from '../shared/types'

/**
 * Reports and the CSV export. Pure functions over a database handle, so they run in the reports worker thread
 * (on its own read-only connection) and never block the order screen, and can be tested directly.
 */

const HISTORY_COLS = `o.id, o.table_name AS tableName, o.employee_name AS employeeName, p.employee_name AS paidBy,
  o.opened_at AS openedAt, o.closed_at AS closedAt, o.total_cents AS totalCents, p.method,
  o.subtotal_cents AS subtotalCents, o.discount_pct AS discountPct`
const PROFIT_COL = `o.total_cents - (SELECT COALESCE(SUM(i.qty*i.cost_cents),0) FROM order_items i WHERE i.order_id=o.id)`
export const historySql = (admin: boolean, order: 'ASC' | 'DESC' = 'DESC'): string =>
    `SELECT ${HISTORY_COLS}, ${admin ? PROFIT_COL : 'NULL'} AS profitCents
     FROM orders o
              JOIN payments p ON p.order_id = o.id
     WHERE o.status = 'PAID'
       AND o.closed_at >= ?
       AND o.closed_at < ?
     ORDER BY o.closed_at ${order} LIMIT ?`

/** Aggregate statements inside one read transaction, so every number describes the same moment. */
export function buildReport(db: Database.Database, from: number, to: number): Report {
    return db.transaction(() => {
        const W = "o.status='PAID' AND o.closed_at>=? AND o.closed_at<?"
        const pay = db.prepare(
            `SELECT COALESCE(p.employee_name, '-') name, p.method, COUNT(*) n, SUM(p.amount_cents) c
             FROM orders o
                      JOIN payments p ON p.order_id = o.id
             WHERE ${W}
             GROUP BY 1, 2`).all(from, to) as { name: string; method: string; n: number; c: number }[]
        const sold = db.prepare(
            `SELECT i.name,
                    SUM(i.qty)                                            qty,
                    SUM(i.qty * i.price_cents)                            cents,
                    SUM(i.qty * i.cost_cents)                             cost,
                    SUM(CASE WHEN i.cost_cents = 0 THEN i.qty ELSE 0 END) nocost
             FROM order_items i
                      JOIN orders o ON o.id = i.order_id
             WHERE ${W}
             GROUP BY i.name
             ORDER BY qty DESC, i.name`).all(from, to) as { name: string; qty: number; cents: number; cost: number; nocost: number }[]
        const dur = (db.prepare(`SELECT COALESCE(AVG(o.closed_at - o.opened_at), 0) d FROM orders o WHERE ${W}`)
            .get(from, to) as { d: number }).d
        const v = db.prepare('SELECT COALESCE(SUM(qty),0) n, COALESCE(SUM(qty*price_cents),0) c FROM voids WHERE at>=? AND at<?')
            .get(from, to) as { n: number; c: number }
        const del = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(cents),0) c FROM audit_log
                                WHERE action='paid-order-deleted' AND at>=? AND at<?`).get(from, to) as { n: number; c: number }
        const disc = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(o.subtotal_cents - o.total_cents),0) c FROM orders o
                                 WHERE ${W} AND o.discount_pct > 0`).get(from, to) as { n: number; c: number }
        const byHour = db.prepare(`SELECT CAST(strftime('%H', o.closed_at / 1000, 'unixepoch', 'localtime') AS INTEGER) hour,
                                          COUNT(*) orders, SUM(o.total_cents) cents
                                   FROM orders o WHERE ${W} GROUP BY 1 ORDER BY 1`).all(from, to) as { hour: number; orders: number; cents: number }[]
        let orders = 0, revenue = 0, cash = 0, card = 0
        const byEmp = new Map<string, { orders: number; cents: number }>()
        for (const r of pay) {
            orders += r.n
            revenue += r.c
            if (r.method === 'CASH') cash += r.c; else card += r.c
            const e = byEmp.get(r.name) ?? {orders: 0, cents: 0}
            e.orders += r.n
            e.cents += r.c
            byEmp.set(r.name, e)
        }
        const cost = sold.reduce((a, r) => a + r.cost, 0)
        return {
            orders, revenue, cost, profit: revenue - cost, cash, card,
            itemsSold: sold.reduce((a, r) => a + r.qty, 0), avg: orders ? Math.round(revenue / orders) : 0,
            avgDurationMs: Math.round(dur), uncosted: sold.reduce((a, r) => a + r.nocost, 0),
            top: sold.map((r) => ({name: r.name, qty: r.qty, cents: r.cents, profit: r.cents - r.cost})),
            employees: [...byEmp].map(([name, e]) => ({name, ...e})).sort((a, b) => b.cents - a.cents),
            voids: {count: v.n, cents: v.c},
            deleted: {count: del.n, cents: del.c},
            discounts: {count: disc.n, cents: disc.c},
            byHour,
            // only products whose stock is tracked have a meaningful quantity
            inventory: db.prepare('SELECT name, quantity FROM products WHERE track_stock=1 ORDER BY sort, name').all() as { name: string; quantity: number }[]
        }
    })()
}

const p2 = (n: number): string => String(n).padStart(2, '0')
const dateOf = (ms: number): string => {
    const x = new Date(ms)
    return `${p2(x.getDate())}/${p2(x.getMonth() + 1)}/${x.getFullYear()}`
}
const timeOf = (ms: number): string => {
    const x = new Date(ms)
    return `${p2(x.getHours())}:${p2(x.getMinutes())}`
}

/**
 * One CSV cell. Text that starts with = + - @ (or a tab/CR) is prefixed with ' so Excel never runs it as a formula.
 * Numbers are written unquoted so they stay numbers (a negative profit too). The file uses ';' between cells, the
 * Excel convention where the decimal separator is a comma, so decimals are written with a comma: 2,50.
 */
export const csvCell = (v: string | number): string => {
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return '""'
        return Number.isInteger(v) ? String(v) : v.toFixed(2).replace('.', ',')
    }
    let s = v
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
    return `"${s.replace(/"/g, '""')}"`
}
const amount = (cents: number): number => Math.round(cents) / 100

/** Streams every paid order of the period to the file in batches. Returns the number of orders written. */
export function writeCsv(db: Database.Database, from: number, to: number, file: string): number {
    const fd = openSync(file, 'w')
    let n = 0
    try {
        writeSync(fd, '\ufeff' + ['Order', 'Date', 'Opened', 'Paid', 'Minutes at table', 'Table', 'Opened by', 'Paid by', 'Method', 'Total', 'Cost', 'Profit', 'Discount %', 'Discount']
            .map(csvCell).join(';') + '\r\n')
        let batch: string[] = []
        for (const o of db.prepare(historySql(true, 'ASC')).iterate(from, to, -1) as Iterable<HistoryRow>) {
            const profit = o.profitCents ?? 0
            batch.push([
                o.id, dateOf(o.closedAt), timeOf(o.openedAt), timeOf(o.closedAt), Math.round((o.closedAt - o.openedAt) / 60000),
                o.tableName, o.employeeName ?? '', o.paidBy ?? '', o.method,
                amount(o.totalCents), amount(o.totalCents - profit), amount(profit),
                o.discountPct ?? 0, amount((o.subtotalCents ?? o.totalCents) - o.totalCents)
            ].map(csvCell).join(';'))
            n++
            if (batch.length >= 1000) {
                writeSync(fd, batch.join('\r\n') + '\r\n')
                batch = []
            }
        }
        if (batch.length) writeSync(fd, batch.join('\r\n') + '\r\n')
    } finally {
        closeSync(fd)
    }
    return n
}
