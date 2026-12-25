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

/** Typed bridge to the main process: api.addItem(...) etc. */
export const api = new Proxy({} as Async<typeof MainApi>, {
    get: (_t, name: string) => (...args: unknown[]) => window.api.call(name, ...args).catch((e) => {
        const err = clean(e)
        if (ENDED.has(err.message)) window.dispatchEvent(new CustomEvent(SESSION_ENDED, {detail: err.message}))
        throw err
    })
})
