import {randomBytes} from 'node:crypto'
import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {one, run, tx} from './db'
import {PIN_RESET, setPepper} from './security'

/** The part of Electron's safeStorage we use (DPAPI on Windows: only this Windows user on this PC can decrypt). */
export interface KeyStore {
    isEncryptionAvailable(): boolean
    encryptString(s: string): Buffer
    decryptString(b: Buffer): string
}

export type PinKeyState = 'ok' | 'created' | 'reset' | 'unavailable'

/**
 * Loads the PIN key (pin.key next to the database; it is NOT part of any backup) or creates it.
 *
 * When the key is missing or cannot be decrypted while PINs made with it exist, those PINs can never be checked
 * again: this happens after restoring a backup on another PC or a new Windows user profile. Those employees then
 * choose a new PIN at their next login (recorded in the audit log). Whoever restores a backup already holds all of
 * its data, so this gives away nothing the file did not.
 */
export function initPinKey(file: string, store: KeyStore): PinKeyState {
    if (!store.isEncryptionAvailable()) {
        setPepper(null)
        return 'unavailable'
    }
    if (existsSync(file)) {
        try {
            const key = Buffer.from(store.decryptString(readFileSync(file)), 'hex')
            if (key.length === 32) {
                setPepper(key)
                return 'ok'
            }
        } catch { /* unreadable: replaced below */
        }
        renameSync(file, `${file}.unreadable-${Date.now()}`)
    }
    const key = randomBytes(32)
    const tmp = file + '.tmp'
    writeFileSync(tmp, store.encryptString(key.toString('hex')))
    renameSync(tmp, file)
    setPepper(key)

    const stranded = one<{ n: number }>("SELECT COUNT(*) n FROM employees WHERE pin_hash LIKE 'scrypt2$%'")!.n
    if (!stranded) return 'created'
    tx(() => {
        run("UPDATE employees SET pin_hash=? WHERE pin_hash LIKE 'scrypt2$%'", PIN_RESET)
        run(`INSERT INTO audit_log(at, action, detail) VALUES (?, 'pins-reset',
             'PIN key not found on this PC (backup restored elsewhere or new Windows profile): employees choose new PINs')`, Date.now())
    })
    return 'reset'
}
