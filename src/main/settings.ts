import {hostname} from 'node:os'
import type {SettingKey, Settings} from '../shared/types'
import {stripControl} from './sanitize'

export const DEFAULTS: Settings = {
    cafeName: 'My Café',
    language: 'en', // 'en' | 'sq' | 'mk'
    layout: 'classic', // 'classic' (tables, then order) | 'split' (tables | order on one page)
    cardEnabled: '1',
    address: '',
    currency: 'EUR',
    footer: 'Thank you!',
    printMode: 'windows', // 'windows' | 'escpos' | 'none'
    printerName: '',
    silentPrint: '0',
    escposTarget: '',
    paperChars: '48',
    keyboardShortcuts: '0',
    adminIdleMin: '5', // an admin session ends after this many idle minutes ('0' = never)
    uiScale: 'auto', // 'auto' (bigger on big screens) | '100' | '115' | '130' | '150'
    staffMaxDiscount: '0', // highest discount in % staff may give (admins: any)
    lowStockAt: '5', // a tracked product with this many or fewer left is "running low" ('0' = no alerts)
    dayStartHour: '0' // hour the business day starts (0-8), for cafés open past midnight
}

/** A Windows printer share must be on THIS PC: a share on another computer would make Windows send it the
 *  user's login hash. Network printers are reached by IP/host and port instead. */
const SHARE = /^\\\\([\w.-]+)\\[\w .-]+$/
const localShareHost = (h: string): boolean =>
    ['localhost', '127.0.0.1', hostname().toLowerCase()].includes(h.toLowerCase())

export const validPrinterTarget = (v: string): boolean => {
    const share = SHARE.exec(v)
    if (share) return localShareHost(share[1])
    if (v.startsWith('\\')) return false
    return /^COM\d{1,3}$/i.test(v) || /^[\w.-]+(:\d{1,5})?$/.test(v)
}

/**
 * The one place that decides what a setting may contain. Used when an admin saves settings AND when settings are
 * read from the database, so a value written by an older version or inside a restored backup is checked too.
 */
export function cleanSetting(k: SettingKey, raw: unknown): string {
    const v = typeof raw === 'string' ? stripControl(raw).trim() : ''
    if (v.length > 200) throw new Error('Text is too long')
    switch (k) {
        case 'cafeName':
            if (!v) throw new Error('Café name is required')
            return v
        case 'currency':
            if (!/^[A-Za-z]{3}$/.test(v)) throw new Error('Currency must be a 3-letter code, for example EUR')
            return v.toUpperCase()
        case 'printMode':
            if (!['windows', 'escpos', 'none'].includes(v)) throw new Error('Invalid printer type')
            return v
        case 'silentPrint':
        case 'cardEnabled':
        case 'keyboardShortcuts':
            return v === '1' ? '1' : '0'
        case 'language':
            if (!['en', 'sq', 'mk'].includes(v)) throw new Error('Invalid language')
            return v
        case 'layout':
            return v === 'split' ? 'split' : 'classic'
        case 'paperChars':
            return v === '32' ? '32' : '48'
        case 'escposTarget':
            if (v && !validPrinterTarget(v)) throw new Error('Printer address looks wrong. Use an IP address, \\\\localhost\\ShareName or COM3.')
            return v
        case 'staffMaxDiscount':
            if (!/^\d{1,3}$/.test(v) || Number(v) > 100) throw new Error('Staff discount limit must be 0 to 100 %')
            return String(Number(v))
        case 'lowStockAt':
            if (!/^\d{1,4}$/.test(v)) throw new Error('Low stock level must be a whole number')
            return String(Number(v))
        case 'dayStartHour':
            if (!/^\d$/.test(v) || Number(v) > 8) throw new Error('The day can start at 0 to 8 o\'clock')
            return v
        case 'uiScale':
            return ['auto', '100', '115', '130', '150'].includes(v) ? v : 'auto'
        case 'adminIdleMin':
            if (!/^\d{1,3}$/.test(v) || Number(v) > 240) throw new Error('Auto logout must be 0 to 240 minutes')
            return String(Number(v))
        default:
            return v
    }
}

/** Stored value, or the default when the stored one would not pass cleanSetting. Never throws. */
export function storedSetting(k: SettingKey, raw: unknown): string {
    try {
        return cleanSetting(k, raw)
    } catch {
        return DEFAULTS[k]
    }
}
