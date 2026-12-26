import {useCallback, useEffect, useState} from 'react'
import {api} from '../api'
import {useApp} from '../ctx'
import {useT} from '../i18n'
import {Modal} from '../ui'
import {clock, dateStr, money, msg, toCents} from '../util'
import type {CashMove, DaySummary, Drawer} from '../../../shared/types'

/**
 * The cash drawer of the current business day.
 * Everyone: starting cash, cash in/out with a reason, counting the cash.
 * Staff count "blind" (they never see what is expected); admins see expected, difference and the end-of-day summary.
 */
export default function Cash() {
    const {user, settings, toast} = useApp()
    const t = useT()
    const cur = settings.currency
    const [d, setD] = useState<Drawer | null>(null)
    const [sum, setSum] = useState<DaySummary | null>(null)
    const [floatOpen, setFloatOpen] = useState(false)
    const [move, setMove] = useState<'in' | 'out' | null>(null)
    const [counted, setCounted] = useState('')
    const [countNote, setCountNote] = useState('')
    const [result, setResult] = useState<{ expectedCents: number | null; diffCents: number | null } | null>(null)

    const load = useCallback(async () => {
        try {
            setD(await api.getDrawer())
            if (user.isAdmin) setSum(await api.daySummary())
        } catch (e) {
            toast(msg(e), 'err')
        }
    }, [user.isAdmin, toast])
    useEffect(() => {
        void load()
    }, [load])

    const saveCount = async (): Promise<void> => {
        const c = toCents(counted)
        if (!Number.isFinite(c) || c < 0) return toast(t('enterAmount'), 'err')
        try {
            setResult(await api.countCash(c, countNote))
            setCounted('')
            setCountNote('')
            toast(t('countSaved'))
            await load()
        } catch (e) {
            toast(msg(e), 'err')
        }
    }
    const printSummary = async (): Promise<void> => {
        const r = await api.printDaySummary()
        toast(r.ok ? t('sentToPrinter') : r.error ?? t('printFailed'), r.ok ? 'ok' : 'err')
    }

    if (!d) return null
    const kindLabel = (m: CashMove): string => (m.kind === 'float' ? t('floatLabel') : m.kind === 'in' ? t('cashIn') : t('cashOut'))
    const diffText = (diff: number): string =>
        diff === 0 ? t('countExact') : `${money(Math.abs(diff), cur)} ${diff > 0 ? t('countOver') : t('countShort')}`

    return (
        <>
            <div className="pagehead">
                <h1>{t('cashTitle')}</h1>
                <p className="mute">{t('businessDay', {date: dateStr(d.from)})}</p>
            </div>
            <div className="cols cash-cols">
                <div className="card">
                    <h3>{t('drawerTitle')}</h3>
                    <div className="drawer-figures">
                        <div><span>{t('floatLabel')}</span><b>{d.floatCents === null ? t('notSet') : money(d.floatCents, cur)}</b></div>
                        <div><span>{t('cashIn')}</span><b>{money(d.cashInCents, cur)}</b></div>
                        <div><span>{t('cashOut')}</span><b>{money(d.cashOutCents, cur)}</b></div>
                        {d.cashSalesCents !== null && <div><span>{t('cashSales')}</span><b>{money(d.cashSalesCents, cur)}</b></div>}
                        {d.expectedCents !== null && <div className="expected"><span>{t('expectedInDrawer')}</span><b>{money(d.expectedCents, cur)}</b></div>}
                    </div>
                    <div className="row3">
                        <button className="btn" onClick={() => setFloatOpen(true)}>{t('setFloat')}</button>
                        <button className="btn" onClick={() => setMove('in')}>{t('cashIn')}</button>
                        <button className="btn" onClick={() => setMove('out')}>{t('cashOut')}</button>
                    </div>
                    <h4>{t('movesTitle')}</h4>
                    {d.moves.length === 0 ? <p className="mute">{t('noMoves')}</p> : (
                        <ul className="move-list">
                            {d.moves.map((m) => <li key={m.id}>
                                <span className="when">{clock(m.at)}</span>
                                <span className="what"><b>{kindLabel(m)}</b>{m.reason && <> {m.reason}</>}<small>{m.employeeName}</small></span>
                                <span className={'amt' + (m.kind === 'out' ? ' out' : '')}>{m.kind === 'out' ? '−' : ''}{money(m.cents, cur)}</span>
                            </li>)}
                        </ul>
                    )}
                </div>

                <div className="card">
                    <h3>{t('countTitle')}</h3>
                    <p className="mute">{user.isAdmin ? t('countHintAdmin') : t('countHintStaff')}</p>
                    <label className="field">{t('counted')}
                        <input inputMode="decimal" autoComplete="off" value={counted} placeholder="0.00"
                               onChange={(e) => setCounted(e.target.value.replace(/[^\d.,]/g, ''))}/>
                    </label>
                    <label className="field">{t('countNote')}
                        <input value={countNote} maxLength={80} onChange={(e) => setCountNote(e.target.value)}/>
                    </label>
                    <button className="btn big primary" disabled={!counted} onClick={saveCount}>{t('saveCount')}</button>
                    {result && result.diffCents !== null && (
                        <div className={'count-result' + (result.diffCents < 0 ? ' short' : result.diffCents > 0 ? ' over' : '')} aria-live="polite">
                            <span>{t('expectedInDrawer')}: {money(result.expectedCents!, cur)}</span><b>{diffText(result.diffCents)}</b>
                        </div>
                    )}
                    <h4>{t('countsTitle')}</h4>
                    {d.counts.length === 0 ? <p className="mute">{t('noCounts')}</p> : (
                        <ul className="move-list">
                            {d.counts.map((c) => <li key={c.id}>
                                <span className="when">{clock(c.at)}</span>
                                <span className="what"><b>{money(c.countedCents, cur)}</b>{c.note && <> {c.note}</>}<small>{c.employeeName}</small></span>
                                {c.diffCents !== null &&
                                    <span className={'amt' + (c.diffCents < 0 ? ' out' : '')}>{diffText(c.diffCents)}</span>}
                            </li>)}
                        </ul>
                    )}
                </div>
            </div>

            {!!user.isAdmin && sum && (
                <div className="card day-summary">
                    <div className="sectionhead">
                        <h3>{t('daySummary')}</h3>
                        <button className="btn sm" onClick={printSummary}>{t('printSummary')}</button>
                    </div>
                    {sum.open.count > 0 && <p className="notice">{t('openTablesWarn', {n: sum.open.count, amount: money(sum.open.cents, cur)})}</p>}
                    <div className="stats">
                        <div className="stat hero"><span>{t('revenue')}</span><b>{money(sum.report.revenue, cur)}</b></div>
                        <div className="stat"><span>{t('orders')}</span><b>{sum.report.orders}</b></div>
                        <div className="stat"><span>{t('cash')}</span><b>{money(sum.report.cash, cur)}</b></div>
                        <div className="stat"><span>{t('card')}</span><b>{money(sum.report.card, cur)}</b></div>
                        <div className="stat"><span>{t('discounts')}</span><b>{money(sum.report.discounts.cents, cur)}</b></div>
                        <div className="stat"><span>{t('voidsShort')}</span><b>{money(sum.report.voids.cents, cur)}</b></div>
                    </div>
                </div>
            )}

            {floatOpen && <AmountModal title={t('setFloat')} initial={d.floatCents} needReason={false} onClose={() => setFloatOpen(false)}
                                       onSave={async (c) => {
                                           setD(await api.setFloat(c))
                                           setFloatOpen(false)
                                           await load()
                                       }}/>}
            {move && <AmountModal title={move === 'in' ? t('cashIn') : t('cashOut')} needReason
                                  hint={move === 'in' ? t('cashInHint') : t('cashOutHint')} onClose={() => setMove(null)}
                                  onSave={async (c, reason) => {
                                      setD(await api.addCashMove(move, c, reason ?? ''))
                                      setMove(null)
                                      await load()
                                  }}/>}
        </>
    )
}

function AmountModal({title, hint, initial, needReason, onClose, onSave}: {
    title: string; hint?: string; initial?: number | null; needReason: boolean
    onClose: () => void; onSave: (cents: number, reason?: string) => Promise<void>
}) {
    const t = useT()
    const {toast} = useApp()
    const [amount, setAmount] = useState(initial ? (initial / 100).toFixed(2) : '')
    const [reason, setReason] = useState('')
    const [busy, setBusy] = useState(false)
    const cents = toCents(amount)
    const ok = Number.isFinite(cents) && cents >= 0 && (!needReason || (cents > 0 && reason.trim().length > 0))
    return (
        <Modal title={title} onClose={onClose} dismissable={false}>
            {hint && <p className="mute para">{hint}</p>}
            <label className="field">{t('amount')}
                <input inputMode="decimal" autoComplete="off" value={amount} placeholder="0.00"
                       onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ''))}/>
            </label>
            {needReason && <label className="field">{t('discountReason')}
                <input value={reason} maxLength={60} onChange={(e) => setReason(e.target.value)}/>
            </label>}
            <div className="row2">
                <button className="btn big" onClick={onClose}>{t('cancel')}</button>
                <button className="btn big primary" disabled={!ok || busy} onClick={async () => {
                    setBusy(true)
                    try {
                        await onSave(cents, reason.trim())
                    } catch (e) {
                        toast(msg(e), 'err')
                        setBusy(false)
                    }
                }}>{t('save')}</button>
            </div>
        </Modal>
    )
}
