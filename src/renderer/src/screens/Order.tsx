import type {ReactNode} from 'react'
import {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {api} from '../api'
import {useApp} from '../ctx'
import {IconBack, IconCard, IconCash, IconCheck, IconClose, IconMinus, IconPlus, IconPrinter, IconSwap} from '../icons'
import {useT} from '../i18n'
import type {MenuView} from '../menuCache'
import {firstCategory, getMenu, menuVersion, setMenu} from '../menuCache'
import {Confirm, Modal, ReceiptPreview} from '../ui'
import {money, msg, toCents} from '../util'
import type {MoveResult, Order, OrderItem, Product, StockList, TableRef, TableRow} from '../../../shared/types'
import {freshUnits} from '../../../shared/types'
import type {PreviewData} from '../../../main/print'

type VoidAsk = { item: OrderItem; mode: 'dec' | 'remove' }

const sameItem = (a: OrderItem, b: OrderItem): boolean =>
    a.id === b.id && a.qty === b.qty && a.addedAt === b.addedAt && a.priceCents === b.priceCents && a.name === b.name &&
    a.lastAddedAt === b.lastAddedAt && a.freshQty === b.freshQty

/** Product id -> quantity left, only for products that track stock. */
type Stock = ReadonlyMap<number, number>
const toStock = (l: StockList): Stock => new Map(l)
/** A copy of the stock with `delta` applied to a tracked product (untracked products are not in the map). */
const shift = (s: Stock, productId: number | null, delta: number): Stock => {
    if (productId === null || !s.has(productId)) return s
    const n = new Map(s)
    n.set(productId, s.get(productId)! + delta)
    return n
}
/** The same line with one more unit, as the core records it (counts as just added). */
const plusOne = (x: OrderItem): OrderItem => {
    const t = Date.now()
    return {...x, qty: x.qty + 1, freshQty: freshUnits(x, t) + 1, lastAddedAt: t}
}

/** Keeps object identity for everything that did not change, so unchanged lines are not re-rendered and an
 *  identical database answer produces no update at all. */
function reconcile(prev: Order | null, next: Order | null): Order | null {
    if (!prev || !next) return next
    const items = next.items.map((n) => prev.items.find((p) => sameItem(p, n)) ?? n)
    const same = items.length === prev.items.length && items.every((it, i) => it === prev.items[i]) &&
        prev.id === next.id && prev.totalCents === next.totalCents && prev.status === next.status && prev.employeeName === next.employeeName
    return same ? prev : {...next, items}
}

const LINE_LABELS = {less: '−', more: '+', remove: '×'} // screen-reader prefixes, module-level so the memoised lines stay stable

const Line = memo(function Line({it, cur, onInc, onDec, onRemove}: {
    it: OrderItem; cur: string
    onInc: (it: OrderItem) => void; onDec: (it: OrderItem) => void; onRemove: (it: OrderItem) => void
}) {
    return (
        <div className="line">
            <div className="nm">
                <span>{it.name}</span>
                <small>{money(it.priceCents, cur)}</small>
            </div>
            <div className="stepper">
                <button aria-label={`${LINE_LABELS.less} ${it.name}`} disabled={it.id < 0} onClick={() => onDec(it)}>
                    <IconMinus size={18}/></button>
                <b>{it.qty}</b>
                <button aria-label={`${LINE_LABELS.more} ${it.name}`} disabled={it.id < 0} onClick={() => onInc(it)}>
                    <IconPlus size={18}/></button>
            </div>
            <div className="amt">{money(it.qty * it.priceCents, cur)}</div>
            <button className="icon-btn" aria-label={`${LINE_LABELS.remove} ${it.name}`} disabled={it.id < 0}
                    onClick={() => onRemove(it)}><IconClose size={18}/></button>
        </div>
    )
})

/** One product button. Only the button whose stock changed re-renders on a tap. */
const ProductButton = memo(function ProductButton({p, cur, hot, left, onAdd}: {
    p: Product; cur: string; hot?: boolean; left: number | undefined; onAdd: (p: Product) => void
}) {
    const t = useT()
    const out = left !== undefined && left <= 0
    return (
        <button className={'prod' + (hot ? ' hot' : '') + (out ? ' out' : '')} disabled={out} onClick={() => onAdd(p)}>
            <span>{p.name}</span>
            <small>{money(p.priceCents, cur)}{left !== undefined &&
                <em className={'stock' + (left <= 3 ? ' low' : '')}>{out ? t('soldOut') : t('left', {n: left})}</em>}</small>
        </button>
    )
})

const ProductGrid = memo(function ProductGrid({products, cur, hot, stock, onAdd}: {
    products: Product[];
    cur: string;
    hot?: boolean;
    stock: Stock;
    onAdd: (p: Product) => void
}) {
    return (
        <div className={'grid' + (hot ? ' top' : '')}>
            {products.map((p) => <ProductButton key={p.id} p={p} cur={cur} hot={hot} left={stock.get(p.id)} onAdd={onAdd}/>)}
        </div>
    )
})

export default function OrderScreen({table, mode, onBack, onMoved, onOrder}: {
    table: TableRef
    mode: 'page' | 'pane'
    onBack: () => void
    onMoved: (t: TableRef) => void
    onOrder: (tableId: number, order: Order | null) => void
}) {
    const {user, settings, toast} = useApp()
    const t = useT()
    const cur = settings.currency
    const [order, setOrderState] = useState<Order | null>(null)
    const [loaded, setLoaded] = useState(false)
    const [menu, setMenuState] = useState<MenuView | null>(getMenu) // cached menu: first products are visible immediately
    const [top, setTop] = useState<Product[]>([])
    const [productSearch, setProductSearch] = useState('')
    const [cat, setCat] = useState<number | null>(() => firstCategory(getMenu()))
    const [stock, setStockState] = useState<Stock>(() => new Map())
    const stockRef = useRef<Stock>(stock)
    const setStock = useCallback((s: Stock) => {
        stockRef.current = s
        setStockState(s)
    }, [])
    const [modal, setModal] = useState<null | 'pay' | 'move'>(null)
    const [deleteAsk, setDeleteAsk] = useState(false)
    const [moreOpen, setMoreOpen] = useState(false)
    const [ask, setAsk] = useState<VoidAsk | null>(null)
    const orderRef = useRef<Order | null>(null) // the latest order, readable synchronously by optimistic updates
    const pending = useRef(0)
    const waiters = useRef<(() => void)[]>([])
    const tempId = useRef(0)
    const end = useRef<HTMLDivElement>(null)

    const apply = useCallback((o: Order | null): void => {
        const next = reconcile(orderRef.current, o)
        if (next === orderRef.current) return // the database confirmed exactly what is already on screen
        orderRef.current = next
        setOrderState(next)
        onOrder(table.id, next) // patch just this table's tile
    }, [table.id, onOrder])

    useEffect(() => {
        let live = true
        api.getTableWorkspace(table.id, menuVersion()).then((ws) => {
            if (!live) return
            if (ws.menu) {
                const m = setMenu(ws.menu);
                setMenuState(m);
                setCat((c) => c ?? firstCategory(m))
            }
            setTop(ws.top)
            setStock(toStock(ws.stock))
            setLoaded(true)
            if (pending.current === 0) apply(ws.order) // a tap made before this arrived brings its own, newer, answer
        }).catch((e) => toast(msg(e), 'err'))
        return () => {
            live = false
        }
    }, [table.id, apply, toast, setStock])

    useEffect(() => {
        end.current?.scrollIntoView({block: 'end'})
    }, [order?.items.length])

    /**
     * Runs one change. `optimistic` (only used for add / +1) paints the result immediately; the database answer then
     * replaces it. While several changes are in flight only the LAST answer is applied, so the screen never flickers
     * back. If anything fails the screen is re-read from the database. Payment never goes through this path.
     */
    /** Resolves once every change made so far has been answered by the database. Money actions wait for this
     *  instead of showing a disabled button, so nothing re-renders just to toggle a flag. */
    const settled = useCallback((): Promise<void> =>
        pending.current === 0 ? Promise.resolve() : new Promise<void>((r) => {
            waiters.current.push(r)
        }), [])
    const release = useCallback((): void => {
        if (pending.current === 0) {
            const w = waiters.current;
            waiters.current = [];
            w.forEach((r) => r())
        }
    }, [])

    const mutate = useCallback(async (optimistic: ((o: Order | null) => Order | null) | null, call: () => Promise<Order | null>,
                                      stockChange?: [number | null, number]): Promise<void> => {
        pending.current++
        if (optimistic) apply(optimistic(orderRef.current))
        if (stockChange) setStock(shift(stockRef.current, stockChange[0], stockChange[1]))
        try {
            const o = await call()
            pending.current--
            if (pending.current === 0) apply(o)
        } catch (e) {
            pending.current--
            toast(msg(e), 'err')
            if (pending.current === 0) {
                try {
                    const [o, st] = await Promise.all([api.getTableOrder(table.id), api.getStock()])
                    apply(o)
                    setStock(toStock(st))
                } catch { /* the next action re-reads */
                }
            }
        }
        release()
    }, [apply, release, table.id, toast, setStock])

    const add = useCallback((p: Product): void => {
        const left = stockRef.current.get(p.id)
        if (left !== undefined && left <= 0) {
            toast(t('errOutOfStock'), 'err')
            return
        }
        void mutate((o) => {
            const base: Order = o ?? {
                id: -1, tableId: table.id, tableName: table.name, employeeId: user.id, employeeName: user.name,
                status: 'OPEN', openedAt: Date.now(), closedAt: null, totalCents: 0, items: [], payment: null
            }
            const i = base.items.findIndex((x) => x.productId === p.id && x.priceCents === p.priceCents)
            const now = Date.now()
            const items = i >= 0
                ? base.items.map((x, k) => (k === i ? plusOne(x) : x))
                : [...base.items, {
                    id: --tempId.current - 1,
                    productId: p.id,
                    name: p.name,
                    priceCents: p.priceCents,
                    qty: 1,
                    addedAt: now,
                    lastAddedAt: now,
                    freshQty: 1
                }]
            return {...base, items, totalCents: base.totalCents + p.priceCents}
        }, () => api.addItem(table.id, p.id), [p.id, -1])
    }, [mutate, table.id, table.name, user.id, user.name, toast, t])

    const inc = useCallback((it: OrderItem): void => {
        const left = it.productId === null ? undefined : stockRef.current.get(it.productId)
        if (left !== undefined && left <= 0) {
            toast(t('errOutOfStock'), 'err')
            return
        }
        void mutate((o) => o && {
                ...o,
                items: o.items.map((x) => (x.id === it.id ? plusOne(x) : x)),
                totalCents: o.totalCents + it.priceCents
            },
            () => api.changeQty(it.id, 1), [it.productId, -1])
    }, [mutate, toast, t])
    // Only units added in the last minutes go without asking; anything served is a void and needs a confirmation.
    const dec = useCallback((it: OrderItem): void => {
        if (freshUnits(it) === 0) setAsk({item: it, mode: 'dec'})
        else void mutate(null, () => api.changeQty(it.id, -1), [it.productId, 1])
    }, [mutate])
    const remove = useCallback((it: OrderItem): void => {
        if (it.qty - freshUnits(it) > 0) setAsk({item: it, mode: 'remove'})
        else void mutate(null, () => api.removeItem(it.id), [it.productId, it.qty])
    }, [mutate])
    const confirmVoid = (): void => {
        const a = ask
        setAsk(null)
        if (a) void mutate(null, () => (a.mode === 'dec' ? api.changeQty(a.item.id, -1) : api.removeItem(a.item.id)),
            [a.item.productId, a.mode === 'dec' ? 1 : a.item.qty])
    }

    const query = productSearch.trim().toLocaleLowerCase()
    const found = useMemo(() => (query ? (menu?.products ?? EMPTY).filter((p) => p.name.toLocaleLowerCase().includes(query)) : EMPTY),
        [menu, query])

    /** Money actions only ever run on a state the database has confirmed. */
    const openModal = async (m: 'pay' | 'move'): Promise<void> => {
        await settled();
        if (orderRef.current) setModal(m)
    }

    return (
        <div className={'order' + (mode === 'pane' ? ' pane' : '')}>
            <section className="ticket">
                <header>
                    {mode === 'page' &&
                        <button className="icon-btn" aria-label={t('back')} onClick={onBack}><IconBack/></button>}
                    <h2>{table.name}</h2>
                    <span className="saved"><IconCheck size={16}/>{t('saved')}</span>
                    <div className="ticket-actions">
                        <button className="btn sm" disabled={!order} onClick={() => openModal('move')}><IconSwap
                            size={18}/>{t('move')}</button>
                        {order && (
                            <div className="more-wrap">
                                <button className="btn sm" aria-haspopup="menu" aria-expanded={moreOpen} aria-label={t('moreActions')}
                                        onClick={() => setMoreOpen((v) => !v)}>⋯ {t('more')}</button>
                                {moreOpen && <MoreMenu onClose={() => setMoreOpen(false)}>
                                    <button role="menuitem" className="danger-text" onClick={async () => {
                                        setMoreOpen(false)
                                        await settled()
                                        if (orderRef.current) setDeleteAsk(true)
                                    }}>{t('deleteOrder')}</button>
                                </MoreMenu>}
                            </div>
                        )}
                    </div>
                </header>
                <div className="lines">
                    {loaded && !order && <div className="empty">{t('tapToStart')}</div>}
                    {order?.items.map((it) => (
                        <Line key={it.id} it={it} cur={cur} onInc={inc} onDec={dec} onRemove={remove}/>
                    ))}
                    <div ref={end}/>
                </div>
                <footer>
                    <div className="total"><span>{t('total')}</span><b>{money(order?.totalCents ?? 0, cur)}</b></div>
                    <button className="btn primary big" disabled={!order}
                            onClick={() => openModal('pay')}>{t('requestPayment')}</button>
                </footer>
            </section>

            <section className="menu">
                <input className="product-search" type="search" placeholder={t('searchProducts')} aria-label={t('searchProducts')}
                       value={productSearch} onChange={(e) => setProductSearch(e.target.value)}/>
                {query ? (found.length
                    ? <ProductGrid products={found} cur={cur} stock={stock} onAdd={add}/>
                    : <div className="empty">{t('noProductMatches')}</div>) : <>
                <h4>{t('mostUsed')}</h4>
                <ProductGrid products={top} cur={cur} hot stock={stock} onAdd={add}/>
                <div className="segmented wrap">
                    {menu?.categories.map((c) => <button key={c.id} className={'seg' + (cat === c.id ? ' on' : '')}
                                                         onClick={() => setCat(c.id)}>{c.name}</button>)}
                </div>
                <ProductGrid products={(cat !== null && menu?.byCat.get(cat)) || EMPTY} cur={cur} stock={stock} onAdd={add}/>
                </>}
            </section>

            {modal === 'pay' && order && <PayModal order={order} onClose={() => setModal(null)} onDone={() => {
                apply(null);
                onBack()
            }} onPartial={(rest) => {
                setModal(null)
                apply(rest)
            }}/>}
            {modal === 'move' && order && <MoveModal order={order} onClose={() => setModal(null)}
                                                     onDone={(r) => onMoved({id: r.tableId, name: r.tableName})}/>}
            {ask && (
                <Confirm
                    title={t('voidTitle')}
                    text={t('voidText', {name: ask.item.name, user: user.name})}
                    yes={t('voidItem')} onYes={confirmVoid} onNo={() => setAsk(null)}
                />
            )}
            {deleteAsk && order && <Confirm title={t('deleteOrder')} text={t('deleteOpenOrderWarning')}
                                             yes={t('deleteOrder')} onNo={() => setDeleteAsk(false)} onYes={async () => {
                try {
                    await api.deleteOrder(order.id)
                    setDeleteAsk(false)
                    apply(null)
                    api.getStock().then((st) => setStock(toStock(st))).catch(() => undefined)
                    onBack()
                } catch (e) { toast(msg(e), 'err'); setDeleteAsk(false) }
            }}/>}
        </div>
    )
}

const EMPTY: Product[] = []

/** Quick "received" amounts for a cash payment: exact, then the next round notes above the total. */
function cashSuggestions(total: number): number[] {
    const out = [total]
    for (const step of [500, 1000, 2000, 5000, 10000]) {
        const v = Math.ceil(total / step) * step
        if (v > total && !out.includes(v)) out.push(v)
        if (out.length >= 4) break
    }
    return out
}

function PayModal({order, onClose, onDone, onPartial}: {
    order: Order; onClose: () => void; onDone: () => void; onPartial: (rest: Order) => void
}) {
    const {settings, toast} = useApp()
    const t = useT()
    const [method, setMethod] = useState<'CASH' | 'CARD'>('CASH')
    const [busy, setBusy] = useState(false)
    const [preview, setPreview] = useState<PreviewData | null>(null)
    const [split, setSplit] = useState(false)
    const [pick, setPick] = useState<Record<number, number>>({})
    const [received, setReceived] = useState('')
    const cur = settings.currency
    const printOn = settings.printMode !== 'none'
    const cardOn = settings.cardEnabled === '1'
    const m = cardOn ? method : 'CASH'

    const picked = order.items.filter((i) => (pick[i.id] ?? 0) > 0)
    const due = split ? picked.reduce((a, i) => a + i.priceCents * pick[i.id], 0) : order.totalCents
    const got = received.trim() ? toCents(received) : NaN
    const change = Number.isFinite(got) ? got - due : null
    const setQty = (id: number, q: number, max: number): void => setPick((p) => ({...p, [id]: Math.max(0, Math.min(max, q))}))

    const pay = async (print: boolean): Promise<void> => {
        if (busy) return
        if (split && due === 0) {
            toast(t('splitNothing'), 'err')
            return
        }
        setBusy(true)
        try {
            const everything = !split || order.items.every((i) => (pick[i.id] ?? 0) === i.qty)
            if (everything) {
                const paid = await api.payOrder(order.id, m)
                toast(t('paidAmount', {amount: money(paid.totalCents, cur)}))
                if (print) {
                    const r = await api.printOrder(paid.id)
                    if (!r.ok) toast(t('paidNoPrint', {err: r.error ?? ''}), 'err')
                }
                onDone()
                return
            }
            const r = await api.payItems(order.id, m, picked.map((i) => [i.id, pick[i.id]] as [number, number]))
            toast(t('partPaid', {amount: money(r.paid.totalCents, cur), table: order.tableName}))
            if (print) {
                const pr = await api.printOrder(r.paid.id)
                if (!pr.ok) toast(t('paidNoPrint', {err: pr.error ?? ''}), 'err')
            }
            onPartial(r.rest)
        } catch (e) {
            toast(msg(e), 'err')
            setBusy(false)
        }
    }
    const openPreview = async (): Promise<void> => {
        try {
            setPreview(await api.previewReceipt(order.id, m))
        } catch (e) {
            toast(msg(e), 'err')
        }
    }

    return (
        <>
            <Modal title={order.tableName} onClose={onClose} dismissable={false} className="pay" focusField={false}>
                <div className="pay-cols">
                <div className="pay-col">
                <div className="segmented full">
                    <button className={'seg' + (!split ? ' on' : '')} onClick={() => setSplit(false)}>{t('payAll')}</button>
                    <button className={'seg' + (split ? ' on' : '')} onClick={() => setSplit(true)}>{t('paySplit')}</button>
                </div>
                <div className="paytotal"><span>{split ? t('paySelected') : t('total')}</span><b>{money(due, cur)}</b></div>
                {split ? (
                    <div className="bill split-bill">
                        <p className="mute">{t('splitHint')}</p>
                        {order.items.map((i) => {
                            const q = pick[i.id] ?? 0
                            return <div key={i.id} className={q ? 'on' : ''}>
                                <span>{i.name} <small className="mute">({i.qty})</small></span>
                                <span className="stepper">
                                    <button aria-label={`− ${i.name}`} disabled={q === 0} onClick={() => setQty(i.id, q - 1, i.qty)}><IconMinus size={16}/></button>
                                    <b>{q}</b>
                                    <button aria-label={`+ ${i.name}`} disabled={q === i.qty} onClick={() => setQty(i.id, q + 1, i.qty)}><IconPlus size={16}/></button>
                                    <button className="btn sm" onClick={() => setQty(i.id, q === i.qty ? 0 : i.qty, i.qty)}>{q === i.qty ? '0' : t('all')}</button>
                                </span>
                            </div>
                        })}
                    </div>
                ) : (
                    <div className="bill">
                        {order.items.map((i) => <div key={i.id}>
                            <span>{i.qty} × {i.name}</span><span>{money(i.qty * i.priceCents, cur)}</span></div>)}
                    </div>
                )}
                </div>
                <div className="pay-col">
                {cardOn && (
                    <div className="segmented full">
                        <button className={'seg big' + (method === 'CASH' ? ' on' : '')}
                                onClick={() => setMethod('CASH')}><IconCash/>{t('cash')}</button>
                        <button className={'seg big' + (method === 'CARD' ? ' on' : '')}
                                onClick={() => setMethod('CARD')}><IconCard/>{t('card')}</button>
                    </div>
                )}
                {m === 'CASH' && due > 0 && (
                    <div className="cash-calc">
                        <label className="field">{t('received')}
                            <input inputMode="decimal" autoComplete="off" placeholder={(due / 100).toFixed(2)} value={received}
                                   onChange={(e) => setReceived(e.target.value.replace(/[^\d.,]/g, ''))}/>
                        </label>
                        <div className="quick">
                            {cashSuggestions(due).map((v, k) => <button key={v} className="btn sm"
                                                                       onClick={() => setReceived((v / 100).toFixed(2))}>{k === 0 ? t('exact') : money(v, cur)}</button>)}
                        </div>
                        {change !== null && <div className={'change' + (change < 0 ? ' short' : '')} aria-live="polite">
                            <span>{change < 0 ? t('shortBy') : t('change')}</span><b>{money(Math.abs(change), cur)}</b>
                        </div>}
                    </div>
                )}
                </div>
                </div>
                <div className="row2">
                    <button className={'btn big' + (printOn ? '' : ' primary')} disabled={busy}
                            onClick={() => pay(false)}>{t('pay')}</button>
                    {printOn && <button className="btn big primary" disabled={busy} onClick={() => pay(true)}>
                        <IconPrinter/>{t('payPrint')}</button>}
                </div>
            </Modal>
            {preview && <ReceiptPreview rows={preview.rows} width={preview.width} onClose={() => setPreview(null)}/>}
        </>
    )
}

/** A small drop-down next to a button. Closes on a tap outside or Escape. */
function MoreMenu({children, onClose}: { children: ReactNode; onClose: () => void }) {
    const ref = useRef<HTMLDivElement>(null)
    useEffect(() => {
        ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
        const down = (e: PointerEvent): void => {
            if (!ref.current?.parentElement?.contains(e.target as Node)) onClose()
        }
        const key = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') onClose()
        }
        window.addEventListener('pointerdown', down)
        window.addEventListener('keydown', key)
        return () => {
            window.removeEventListener('pointerdown', down)
            window.removeEventListener('keydown', key)
        }
    }, [onClose])
    return <div ref={ref} className="more-menu" role="menu">{children}</div>
}

function MoveModal({order, onClose, onDone}: { order: Order; onClose: () => void; onDone: (r: MoveResult) => void }) {
    const {toast} = useApp()
    const t = useT()
    const [rows, setRows] = useState<TableRow[]>([])
    useEffect(() => {
        api.listTables().then(setRows).catch((e) => toast(msg(e), 'err'))
    }, [toast])

    const move = async (row: TableRow): Promise<void> => {
        try {
            const r = await api.moveOrder(order.id, row.id)
            toast(t(r.merged ? 'mergedInto' : 'movedTo', {table: r.tableName}))
            onDone(r)
        } catch (e) {
            toast(msg(e), 'err')
        }
    }

    return (
        <Modal title={t('moveTo', {table: order.tableName})} onClose={onClose} wide dismissable={false}>
            <div className="tables small">
                {rows.filter((r) => r.id !== order.tableId).map((r) => (
                    <button key={r.id} className={'tile ' + (r.orderId ? 'busy' : 'free')} onClick={() => move(r)}>
                        <span className="tile-row"><span className="tname">{r.name}</span><i
                            className={'dot ' + (r.orderId ? 'busy' : 'free')}/></span>
                        <span className="state">{r.orderId ? t('mergeOrders') : t('free')}</span>
                    </button>
                ))}
            </div>
        </Modal>
    )
}
