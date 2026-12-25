import {useState} from 'react'
import {api} from '../api'
import {useApp} from '../ctx'
import {useT} from '../i18n'
import {msg} from '../util'

/** Shown right after login to an admin who has no PIN yet. The core allows nothing else until a PIN is set. */
export function SetPin({onDone, onCancel}: { onDone: () => void; onCancel: () => void }) {
    const {user, toast} = useApp()
    const t = useT()
    const [pin, setPin] = useState('')
    const [again, setAgain] = useState('')
    const [err, setErr] = useState('')
    const [busy, setBusy] = useState(false)
    const digits = (v: string): string => v.replace(/\D/g, '').slice(0, 8)

    const min = user.isAdmin ? 6 : 4
    const save = async (): Promise<void> => {
        if (pin.length < min) return setErr(t(user.isAdmin ? 'errAdminPinLen' : 'errPinFormat'))
        if (pin !== again) return setErr(t('pinMismatch'))
        setBusy(true)
        try {
            await api.setOwnPin(pin)
            toast(t('pinSaved'))
            onDone()
        } catch (e) {
            setErr(msg(e))
            setBusy(false)
        }
    }

    return (
        <div className="login">
            <h1>{t('setPinTitle')}</h1>
            <p className="mute">{user.name}</p>
            <form className="card setpin" onSubmit={(e) => {
                e.preventDefault()
                void save()
            }}>
                <p className="mute para">{t(user.isAdmin ? 'setPinText' : 'setPinTextStaff')}</p>
                <label className="field">{t('pinPlaceholder')}
                    <input type="password" inputMode="numeric" autoComplete="new-password" autoFocus value={pin}
                           onChange={(e) => setPin(digits(e.target.value))}/>
                </label>
                <label className="field">{t('repeatPin')}
                    <input type="password" inputMode="numeric" autoComplete="new-password" value={again}
                           onChange={(e) => setAgain(digits(e.target.value))}/>
                </label>
                <div className="err" role="alert">{err}</div>
                <div className="row2">
                    <button type="button" className="btn big" onClick={onCancel}>{t('switchEmployee')}</button>
                    <button type="submit" className="btn big primary" disabled={busy}>{t('save')}</button>
                </div>
            </form>
        </div>
    )
}
