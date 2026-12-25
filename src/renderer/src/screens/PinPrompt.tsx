import {useEffect, useRef, useState} from 'react'
import {api} from '../api'
import {useApp} from '../ctx'
import {useT} from '../i18n'
import {Modal} from '../ui'
import {initials, msg} from '../util'

/**
 * "Confirm with your PIN" before a dangerous admin action (the core decides when it is needed).
 * Same keypad as the login screen, so it works on a touch till; digits, Backspace and Enter work on a keyboard.
 */
export function PinPrompt({onOk, onCancel}: { onOk: () => void; onCancel: () => void }) {
    const {user} = useApp()
    const t = useT()
    const [pin, setPin] = useState('')
    const [err, setErr] = useState('')
    const busy = useRef(false)

    const submit = async (value: string): Promise<void> => {
        if (!value || busy.current) return
        busy.current = true
        try {
            await api.confirmPin(value)
            onOk()
        } catch (e) {
            setErr(msg(e))
            setPin('')
        }
        busy.current = false
    }
    const go = useRef(() => undefined as unknown)
    go.current = () => submit(pin)

    useEffect(() => {
        const h = (e: KeyboardEvent): void => {
            if (/^\d$/.test(e.key)) setPin((p) => (p.length < 8 ? p + e.key : p))
            else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1))
            else if (e.key === 'Enter') {
                e.preventDefault()
                void go.current()
            }
        }
        window.addEventListener('keydown', h)
        return () => window.removeEventListener('keydown', h)
    }, [])

    return (
        <Modal title={t('pinNeededTitle')} onClose={onCancel} dismissable={false} className="pin" focusField={false}>
            <span className="avatar mid">{initials(user.name)}</span>
            <p className="mute">{t('pinNeededText')}</p>
            <div className="dots" aria-label={t('enterPin')}>{Array.from({length: Math.max(6, pin.length)}, (_, i) =>
                <i key={i} className={i < pin.length ? 'on' : ''}/>)}</div>
            <div className="err" role="alert">{err}</div>
            <div className="keys">
                {['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'OK'].map((k) => (
                    <button key={k} className={'btn' + (k === 'OK' ? ' primary' : '')}
                            aria-label={k === '⌫' ? t('deleteDigit') : k === 'OK' ? t('ok') : k} onClick={() => {
                        if (k === '⌫') setPin((p) => p.slice(0, -1))
                        else if (k === 'OK') void go.current()
                        else setPin((p) => (p.length < 8 ? p + k : p))
                    }}>{k}</button>
                ))}
            </div>
        </Modal>
    )
}
