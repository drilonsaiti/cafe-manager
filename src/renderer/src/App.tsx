import {lazy, Suspense, useCallback, useEffect, useMemo, useState} from 'react'
import {api, SESSION_ENDED, setPinAsker} from './api'
import type {Ctx} from './ctx'
import {AppCtx, useApp} from './ctx'
import {SetPin} from './screens/SetPin'
import {PinPrompt} from './screens/PinPrompt'
import {IconMoon, IconSun, IconSwitch} from './icons'
import {errorText, LangCtx, normalizeLang, setLang, translate, useT} from './i18n'
import {initials, money} from './util'
import {patchTable, setTables} from './tablesStore'
import type {Employee, LoginResult, SelfChange, Settings, TableRef, TableRow, User} from '../../shared/types'
import Login from './screens/Login'
import Tables from './screens/Tables'
import OrderScreen from './screens/Order'
import History from './screens/History'
import Cash from './screens/Cash'
// Rarely used, admin-only screens are loaded the first time they are opened.
const Reports = lazy(() => import('./screens/Reports'))
const Admin = lazy(() => import('./screens/Admin'))

type Screen = 'tables' | 'order' | 'history' | 'cash' | 'reports' | 'admin'

function OrderEmptyPreview() {
    const {settings} = useApp()
    const t = useT()
    return <div className="order-preview" aria-label={t('selectTable')}>
        <section className="ticket preview-ticket">
            <header><h2>{t('orders')}</h2></header>
            <div className="empty">{t('selectTable')}</div>
            <footer>
                <div className="total"><span>{t('total')}</span><b>{money(0, settings.currency)}</b></div>
                <button className="btn primary big" disabled>{t('requestPayment')}</button>
            </footer>
        </section>
        <section className="menu preview-menu">
            <h4>{t('mostUsed')}</h4>
            <div className="preview-products" aria-hidden="true">
                <div><span/><small/></div><div><span/><small/></div><div><span/><small/></div>
            </div>
        </section>
    </div>
}

export default function App() {
    const [user, setUser] = useState<User | null>(null)
    const [settings, setSettings] = useState<Settings | null>(null)
    const [screen, setScreen] = useState<Screen>('tables')
    const [table, setTable] = useState<TableRef | null>(null)
    const [darkMode, setDarkMode] = useState(() => localStorage.getItem('cafe-manager-theme') === 'dark')
    const [employees, setEmployees] = useState<Employee[]>([])
    const [note, setNote] = useState<{ m: string; kind: string } | null>(null)
    const [mustSetPin, setMustSetPin] = useState(false)
    const [loginNote, setLoginNote] = useState('')

    const boot = useCallback(async () => {
        const b = await api.getBootData() // settings + employees: one round trip
        setSettings(b.settings);
        setEmployees(b.employees)
    }, [])
    useEffect(() => {
        boot()
    }, [boot])
    useEffect(() => {
        document.documentElement.dataset.theme = darkMode ? 'dark' : 'light'
        localStorage.setItem('cafe-manager-theme', darkMode ? 'dark' : 'light')
    }, [darkMode])
    const reloadSettings = useCallback(async () => setSettings(await api.getSettings()), [])
    const reloadTables = useCallback(async () => setTables(await api.listTables()), [])

    const lang = normalizeLang(settings?.language ?? 'en')
    setLang(lang)

    const toast = useCallback((m: string, kind: 'ok' | 'err' = 'ok') => {
        const text = kind === 'err' ? errorText(m) : m
        setNote({m: text, kind})
        setTimeout(() => setNote((n) => (n && n.m === text ? null : n)), kind === 'err' ? 5000 : 2200)
    }, [])

    /** Back to the login screen. `why` is shown there (e.g. after an idle admin was logged out). */
    const endSession = useCallback(async (why = '') => {
        try {
            await api.logout()
        } catch { /* already logged out */
        }
        try {
            await boot() // employees or settings may have been edited during the shift
        } catch { /* keep the old list */
        }
        setMustSetPin(false)
        setTable(null)
        setScreen('tables')
        setLoginNote(why)
        setUser(null)
    }, [boot])

    /** The logged-in employee edited their own record (name, admin flag, active). */
    const onSelfChanged = useCallback((c: SelfChange) => {
        if (!c) return
        if (!c.user) {
            void endSession()
            return
        }
        setUser(c.user)
        if (!c.user.isAdmin) setScreen('tables')
    }, [endSession])

    // The core ended the session (idle admin): go back to the login screen with a note.
    useEffect(() => {
        const h = (): void => {
            if (user) void endSession(translate(lang, 'sessionEnded'))
        }
        window.addEventListener(SESSION_ENDED, h)
        return () => window.removeEventListener(SESSION_ENDED, h)
    }, [user, endSession, lang])

    // An admin left logged in on a shared till is logged out after the idle time set in Settings.
    useEffect(() => {
        const limit = (Number(settings?.adminIdleMin) || 0) * 60_000
        if (!user?.isAdmin || !limit) return
        let last = Date.now()
        const touch = (): void => {
            last = Date.now()
        }
        const evs = ['pointerdown', 'keydown', 'wheel'] as const
        evs.forEach((e) => window.addEventListener(e, touch, {passive: true}))
        const id = window.setInterval(() => {
            if (Date.now() - last > limit) void endSession(translate(lang, 'sessionEnded'))
        }, 15_000)
        return () => {
            evs.forEach((e) => window.removeEventListener(e, touch))
            clearInterval(id)
        }
    }, [user, settings?.adminIdleMin, endSession, lang])

    // Screen size: on a big screen everything grows (touch targets, prices), so a 1920 px till does not look like a
    // tiny 1366 px layout. The width the layout really has (after scaling) decides the compact top bar, settings, ...
    useEffect(() => {
        const pref = settings?.uiScale ?? 'auto'
        const apply = (): void => {
            const raw = pref === 'auto' ? Math.min(window.innerWidth / 1440, window.innerHeight / 820) : Number(pref) / 100
            const f = Math.max(1, Math.min(1.6, Math.floor(raw * 20) / 20))
            const root = document.documentElement
            root.style.zoom = f === 1 ? '' : String(f)
            const w = window.innerWidth / f
            root.dataset.size = w < 1100 ? 'xs' : w < 1300 ? 's' : 'l'
            root.dataset.h = window.innerHeight / f < 720 ? 'short' : 'tall'
        }
        apply()
        window.addEventListener('resize', apply)
        return () => window.removeEventListener('resize', apply)
    }, [settings?.uiScale])

    // After an admin logs in: products running low (tracked stock at or below the level set in Settings).
    useEffect(() => {
        if (!user?.isAdmin || mustSetPin) return
        api.getAlerts().then((a) => {
            if (a.lowStock.length) toast(translate(lang, 'lowStockLogin', {list: a.lowStock.map((p) => `${p.name} (${p.quantity})`).join(', ')}))
        }).catch(() => undefined)
    }, [user?.id, user?.isAdmin, mustSetPin]) // eslint-disable-line react-hooks/exhaustive-deps

    // The core asks for the PIN again before dangerous admin actions: one prompt for the whole app.
    const [pinAsk, setPinAsk] = useState<{ resolve: () => void; reject: (e: Error) => void } | null>(null)
    useEffect(() => {
        setPinAsker(() => new Promise<void>((resolve, reject) => setPinAsk({resolve, reject})))
        return () => setPinAsker(null)
    }, [])

    const ctx = useMemo<Ctx | null>(
        () => (user && settings ? {user, settings, toast, reloadSettings, reloadTables, onSelfChanged} : null),
        [user, settings, toast, reloadSettings, reloadTables, onSelfChanged]
    )

    const split = settings?.layout === 'split'
    /** Opening a table: classic layout goes to the order page, the one-page layout just fills its right-hand side. */
    const openTable = useCallback((t: TableRow) => {
        if (split && table?.id === t.id) {
            setTable(null)
            return
        }
        setTable({id: t.id, name: t.name});
        if (!split) setScreen('order')
    }, [split, table?.id])
    const closeOrder = useCallback(() => {
        if (split) setTable(null); else setScreen('tables')
    }, [split])
    useEffect(() => {
        if (!split || !table) return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !document.querySelector('.overlay')) setTable(null)
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [split, table?.id])
    const moved = useCallback((t: TableRef) => {
        reloadTables();
        if (split) setTable(t); else setScreen('tables')
    }, [split, reloadTables])

    useEffect(() => {
        if (!user || settings?.keyboardShortcuts !== '1') return
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.altKey && event.key === 'Enter') {
                const target = event.target as HTMLElement
                if (target.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.overlay')) return
                const pay = document.querySelector<HTMLButtonElement>('.order footer button:not(:disabled)')
                if (pay) { event.preventDefault(); pay.click() }
                return
            }
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
            const target = event.target as HTMLElement
            if (target.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('.overlay')) return
            const tiles = [...document.querySelectorAll<HTMLButtonElement>('.tables .tile')]
            if (!tiles.length) return
            const index = tiles.indexOf(document.activeElement as HTMLButtonElement)
            if (index < 0) return
            event.preventDefault()
            const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1
            tiles[(index + delta + tiles.length) % tiles.length].focus()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
    }, [user, settings?.keyboardShortcuts])

    if (!settings) return null
    const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>): string => translate(lang, k, v)

    if (!user || !ctx) {
        return (
            <LangCtx.Provider value={lang}>
                <Login cafe={settings.cafeName} emps={employees} note={loginNote} onLogin={(r: LoginResult) => {
                    setLoginNote('')
                    setMustSetPin(r.mustSetPin)
                    setUser(r.user);
                    setTables(r.tables);
                    setScreen('tables')
                }}/>
            </LangCtx.Provider>
        )
    }

    const logout = (): void => {
        void endSession()
    }

    if (mustSetPin) {
        return (
            <LangCtx.Provider value={lang}>
                <AppCtx.Provider value={ctx}>
                    <SetPin onDone={() => setMustSetPin(false)} onCancel={logout}/>
                    {note && <div className={'toast ' + note.kind} role="status" aria-live="polite">{note.m}</div>}
                </AppCtx.Provider>
            </LangCtx.Provider>
        )
    }
    const tabs: [Screen, string, boolean][] = [
        ['tables', t('tables'), true], ['history', t('orders'), true], ['cash', t('cashTab'), true],
        ['reports', t('reports'), !!user.isAdmin], ['admin', t('settings'), !!user.isAdmin]
    ]
    const onTables = screen === 'tables' || screen === 'order'
    const active: Screen = onTables ? 'tables' : screen

    return (
        <LangCtx.Provider value={lang}>
            <AppCtx.Provider value={ctx}>
                <div className="shell">
                    <nav className="topbar noprint">
                        <div className="brand" title={settings.cafeName}>{settings.cafeName}</div>
                        <div className="segmented">
                            {tabs.filter((x) => x[2]).map(([s, label]) => (
                                <button key={s} className={'seg' + (active === s ? ' on' : '')}
                                        onClick={() => setScreen(s)}>{label}</button>
                            ))}
                        </div>
                        <div className="spacer"/>
                        <div className="who" title={user.name}><span className="avatar sm">{initials(user.name)}</span>
                            <span className="who-name">{user.name}</span></div>
                        <button className="icon-btn theme-toggle" aria-label={darkMode ? t('lightMode') : t('darkMode')}
                                title={darkMode ? t('lightMode') : t('darkMode')} onClick={() => setDarkMode((value) => !value)}>
                            {darkMode ? <IconSun/> : <IconMoon/>}
                        </button>
                        <button className="btn sm switch-btn" onClick={logout} title={t('switchEmployee')}>
                            <IconSwitch size={18}/><span className="label">{t('switchEmployee')}</span>
                        </button>
                    </nav>
                    <main className={'main' + (onTables && (split || screen === 'order') ? ' fill' : '')}>
                        {onTables && split && (
                            <div className="split">
                                <div className="split-tables" onClick={(event) => {
                                    if (!(event.target as HTMLElement).closest('.tile')) setTable(null)
                                }}><Tables compact selectedId={table?.id ?? null}
                                                                      onOpen={openTable}/></div>
                                <div className="split-order">
                                    {table
                                        ? <OrderScreen key={table.id} table={table} mode="pane" onBack={closeOrder}
                                                       onMoved={moved} onOrder={patchTable}/>
                                        : <OrderEmptyPreview/>}
                                </div>
                            </div>
                        )}
                        {onTables && !split && screen === 'tables' && <Tables onOpen={openTable}/>}
                        {onTables && !split && screen === 'order' && table &&
                            <OrderScreen key={table.id} table={table} mode="page" onBack={closeOrder} onMoved={moved}
                                         onOrder={patchTable}/>}
                        {screen === 'history' && <History/>}
                        {screen === 'cash' && <Cash/>}
                        <Suspense fallback={null}>
                            {screen === 'reports' && user.isAdmin ? <Reports/> : null}
                            {screen === 'admin' && user.isAdmin ? <Admin/> : null}
                        </Suspense>
                    </main>
                    {note && <div className={'toast ' + note.kind} role="status" aria-live="polite">{note.m}</div>}
                    {pinAsk && <PinPrompt onOk={() => {
                        pinAsk.resolve()
                        setPinAsk(null)
                    }} onCancel={() => {
                        pinAsk.reject(new Error('Cancelled'))
                        setPinAsk(null)
                    }}/>}
                </div>
            </AppCtx.Provider>
        </LangCtx.Provider>
    )
}
