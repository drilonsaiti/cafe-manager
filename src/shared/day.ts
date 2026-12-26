/**
 * Business day. A café open past midnight sets the hour its day starts (Settings → General): with 5, everything
 * sold until 04:59 still belongs to the evening before ("today", staff access, reports, end-of-day summary).
 */
export const dayStartHourOf = (v: string | undefined): number => {
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 && n <= 8 ? n : 0
}

/** Start (local time) of the business day that contains `ms`. */
export function businessDayStart(ms: number, hour: number): number {
    const d = new Date(ms)
    let start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime()
    if (start > ms) {
        const y = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, hour)
        start = y.getTime()
    }
    return start
}

/** The business day after the one starting at `start` (calendar arithmetic, so daylight-saving days are right). */
export function nextBusinessDay(start: number, hour: number): number {
    const d = new Date(start)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, hour).getTime()
}
