import type {IpcMainInvokeEvent} from 'electron'
import {createHash, randomBytes, scrypt, timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'
import type {User} from '../shared/types'
import {getSettings, one, run} from './db'

const scryptAsync = promisify(scrypt) as (pin: string, salt: Buffer, len: number) => Promise<Buffer>

// ---------- session: who is logged in is decided HERE, never by the UI ----------
interface Session {
    user: User
    /** An admin without a PIN may only set one (or log out) before doing anything else. */
    mustSetPin: boolean
    lastActivity: number
}

let current: Session | null = null

export const setSession = (u: User | null, mustSetPin = false): void => {
    current = u ? {user: u, mustSetPin, lastActivity: Date.now()} : null
}
/** Updates name/admin flag of the logged-in employee after their own record was edited. */
export const updateSessionUser = (u: User): void => {
    if (current) current.user = u
}
export const clearMustSetPin = (): void => {
    if (current) current.mustSetPin = false
}
export const sessionUser = (): User | null => current?.user ?? null

export const me = (): User => {
    if (!current) throw new Error('Select an employee first')
    return current.user
}

export const adminUser = (): User => {
    const u = me()
    if (!u.isAdmin) throw new Error('Only an admin can do this')
    return u
}

/** Callable without logging in (login screen needs these). */
const PUBLIC = new Set(['listEmployees', 'login', 'logout', 'getSettings', 'getBootData'])
/** Allowed while an admin still has to choose a PIN. */
const PIN_SETUP = new Set(['setOwnPin'])
/** Callable by admins only. Everything else needs any logged-in employee. */
const ADMIN = new Set([
    'saveEmployee', 'saveTable', 'moveTable', 'deleteTable', 'saveCategory', 'saveProduct', 'deleteProduct', 'deleteCategory',
    'listProducts', 'listCategories', 'previewSample', 'resetBusinessData',
    'report', 'exportCsv', 'saveSettings', 'backupNow', 'restoreBackup', 'testPrint', 'listPrinters'
])

export function authorize(channel: string, at = Date.now()): void {
    if (PUBLIC.has(channel)) return
    const s = current
    if (!s) throw new Error('Select an employee first')
    // An admin session left open on a shared till ends by itself.
    const idleMin = Number(getSettings().adminIdleMin) || 0
    if (s.user.isAdmin && idleMin > 0 && at - s.lastActivity > idleMin * 60_000) {
        current = null
        throw new Error('Session expired. Log in again.')
    }
    s.lastActivity = at
    if (s.mustSetPin && !PIN_SETUP.has(channel)) throw new Error('Set your PIN first')
    if (ADMIN.has(channel) && !s.user.isAdmin) throw new Error('Only an admin can do this')
}

// ---------- only our own window may talk to the main process ----------
let appUrl = ''
/** The exact address of the app's page (file URL when packaged, the dev server URL during development). */
export const setAppUrl = (url: string): void => {
    appUrl = url
}

export function isAppUrl(url: string): boolean {
    if (!appUrl || !url) return false
    try {
        const a = new URL(url), b = new URL(appUrl)
        if (b.protocol === 'file:') return a.protocol === 'file:' && decodeURIComponent(a.pathname) === decodeURIComponent(b.pathname)
        return a.origin === b.origin
    } catch {
        return false
    }
}

export const validSender = (e: IpcMainInvokeEvent): boolean => isAppUrl(e.senderFrame?.url ?? '')

// ---------- PINs: salted scrypt (async, so a login never freezes the till), constant-time compare ----------
export const PIN_RE = /^\d{4,8}$/

export async function hashPin(pin: string): Promise<string> {
    const salt = randomBytes(16)
    return `scrypt$${salt.toString('hex')}$${(await scryptAsync(pin, salt, 32)).toString('hex')}`
}

export async function verifyPin(stored: string, pin: string): Promise<{ ok: boolean; legacy: boolean }> {
    if (stored.startsWith('scrypt$')) {
        const [, salt, hash] = stored.split('$')
        if (!salt || !hash) return {ok: false, legacy: false}
        const ref = Buffer.from(hash, 'hex')
        const calc = await scryptAsync(pin, Buffer.from(salt, 'hex'), ref.length)
        return {ok: calc.length === ref.length && timingSafeEqual(calc, ref), legacy: false}
    }
    // older unsalted hash: accept once, caller upgrades it
    const calc = Buffer.from(createHash('sha256').update('cafe-pin:' + pin).digest('hex'))
    const ref = Buffer.from(stored)
    return {ok: calc.length === ref.length && timingSafeEqual(calc, ref), legacy: true}
}

// ---------- lockout after repeated wrong PINs (kept in the database, so restarting the app does not reset it) ----------
export function checkLock(id: number, at = Date.now()): void {
    const f = one<{ until: number }>('SELECT until FROM login_fails WHERE employee_id=?', id)
    if (f && f.until > at) throw new Error(`Too many wrong PINs. Try again in ${Math.ceil((f.until - at) / 1000)} seconds.`)
}

export function recordFail(id: number, at = Date.now()): void {
    const n = (one<{ n: number }>('SELECT n FROM login_fails WHERE employee_id=?', id)?.n ?? 0) + 1
    const until = n % 5 === 0 ? at + Math.min(600, 30 * 2 ** (n / 5 - 1)) * 1000 : 0
    run(`INSERT INTO login_fails(employee_id, n, until) VALUES (?, ?, ?)
         ON CONFLICT(employee_id) DO UPDATE SET n=excluded.n, until=MAX(login_fails.until, excluded.until)`, id, n, until)
}

export const clearFails = (id: number): void => {
    run('DELETE FROM login_fails WHERE employee_id=?', id)
}

// ---------- input validation (the UI is not trusted either) ----------
export function int(v: unknown, label: string, min = 0, max = 1_000_000_000): number {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`Invalid ${label}`)
    return v
}

/** Control characters (line breaks, printer escape codes, ...) never belong in a name or a receipt line. */
export const stripControl = (s: string): string => s.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')

export function text(v: unknown, label: string, max = 80): string {
    if (typeof v !== 'string') throw new Error(`Invalid ${label}`)
    const s = stripControl(v).replace(/\s+/g, ' ').trim()
    if (!s) throw new Error(`${label} is required`)
    if (s.length > max) throw new Error(`${label} is too long (max ${max} characters)`)
    return s
}
