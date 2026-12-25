import type {api as MainApi} from '../../main/api'

type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never }

declare global {
    interface Window {
        api: { call: (name: string, ...args: unknown[]) => Promise<unknown> }
    }
}

const clean = (e: unknown): Error =>
    new Error(String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))

/** The core ended the session (idle admin, or the app was reloaded): App goes back to the login screen. */
export const SESSION_ENDED = 'cafe-session-ended'
const ENDED = new Set(['Session expired. Log in again.', 'Select an employee first'])

/** Message the core uses when an action needs the PIN typed again (see requirePin in the core). */
export const PIN_NEEDED = 'Enter your PIN to continue'
/** Set by App: shows the PIN prompt; resolves once the PIN was confirmed, rejects when cancelled. */
let askPin: (() => Promise<void>) | null = null
export const setPinAsker = (f: (() => Promise<void>) | null): void => {
    askPin = f
}

const call = (name: string, args: unknown[]): Promise<unknown> => window.api.call(name, ...args).catch((e) => {
    const err = clean(e)
    if (ENDED.has(err.message)) window.dispatchEvent(new CustomEvent(SESSION_ENDED, {detail: err.message}))
    throw err
})

/**
 * Typed bridge to the main process: api.addItem(...) etc. When the core asks for the PIN again, the PIN prompt
 * opens and the same call is repeated once after the PIN was confirmed; no screen has to handle it itself.
 */
export const api = new Proxy({} as Async<typeof MainApi>, {
    get: (_t, name: string) => async (...args: unknown[]) => {
        try {
            return await call(name, args)
        } catch (e) {
            if ((e as Error).message !== PIN_NEEDED || !askPin) throw e
            await askPin()
            return call(name, args)
        }
    }
})
