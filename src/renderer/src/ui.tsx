import type {ReactNode} from 'react'
import {useEffect, useRef} from 'react'
import {IconClose, IconPrinter} from './icons'
import {useT} from './i18n'
import type {Row} from '../../main/print'
import type {Range, RangeKind} from './util'

// Open dialogs, newest last: only the top one reacts to Escape and keeps the keyboard focus.
const stack: object[] = []
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * dismissable=false: a tap next to the dialog does not close it (payments, confirmations: a stray touch on a
 * touchscreen must not cancel them). Close button and Escape always work.
 */
export function Modal({title, onClose, children, wide, dismissable = true, className = '', focusField = true}: {
    title: string;
    onClose: () => void;
    children: ReactNode;
    wide?: boolean
    dismissable?: boolean
    className?: string
    /** false: start on the first button, not a text field (no on-screen keyboard popping up on a touchscreen) */
    focusField?: boolean
}) {
    const t = useT()
    const box = useRef<HTMLDivElement>(null)
    const close = useRef(onClose)
    close.current = onClose
    useEffect(() => {
        const me = {}
        stack.push(me)
        const before = document.activeElement as HTMLElement | null
        // focus the first field, or else the first button that is not the close button
        const el = box.current
        const first = (focusField ? el?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled)') : null)
            ?? [...(el?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].find((x) => !x.classList.contains('icon-btn'))
        first?.focus()
        const h = (e: KeyboardEvent): void => {
            if (stack[stack.length - 1] !== me) return
            if (e.key === 'Escape') {
                e.stopPropagation()
                close.current()
            } else if (e.key === 'Tab' && el) {
                const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)]
                if (!items.length) return
                const i = items.indexOf(document.activeElement as HTMLElement)
                if (e.shiftKey && i <= 0) {
                    e.preventDefault()
                    items[items.length - 1].focus()
                } else if (!e.shiftKey && i === items.length - 1) {
                    e.preventDefault()
                    items[0].focus()
                }
            }
        }
        window.addEventListener('keydown', h)
        return () => {
            window.removeEventListener('keydown', h)
            stack.splice(stack.indexOf(me), 1)
            if (before?.isConnected) before.focus()
        }
    }, [])
    return (
        <div className="overlay" onMouseDown={(e) => {
            if (dismissable && e.target === e.currentTarget) onClose()
        }}>
            <div ref={box} className={'modal' + (wide ? ' wide' : '') + (className ? ' ' + className : '')} role="dialog" aria-modal="true" aria-label={title}>
                <header><h3>{title}</h3>
                    <button className="icon-btn" aria-label={t('close')} onClick={onClose}><IconClose/></button>
                </header>
                {children}
            </div>
        </div>
    )
}

export function Confirm({title, text, yes, onYes, onNo}: {
    title: string;
    text: string;
    yes: string;
    onYes: () => void;
    onNo: () => void
}) {
    const t = useT()
    return (
        <Modal title={title} onClose={onNo} dismissable={false}>
            <p className="mute para">{text}</p>
            <div className="row2">
                <button className="btn big" onClick={onNo}>{t('cancel')}</button>
                <button className="btn big danger" onClick={onYes}>{yes}</button>
            </div>
        </Modal>
    )
}

const KINDS: [RangeKind, 'today' | 'yesterday' | 'thisWeek' | 'thisMonth' | 'custom'][] =
    [['today', 'today'], ['yesterday', 'yesterday'], ['week', 'thisWeek'], ['month', 'thisMonth'], ['custom', 'custom']]

export function RangePicker({value, onChange}: { value: Range; onChange: (r: Range) => void }) {
    const t = useT()
    return (
        <div className="range noprint">
            <div className="segmented">
                {KINDS.map(([k, label]) => (
                    <button key={k} className={'seg' + (value.kind === k ? ' on' : '')}
                            onClick={() => onChange({...value, kind: k})}>{t(label)}</button>
                ))}
            </div>
            {value.kind === 'custom' && (
                <>
                    <label>{t('from')} <input type="date" value={value.from}
                                              onChange={(e) => onChange({...value, from: e.target.value})}/></label>
                    <label>{t('to')} <input type="date" value={value.to}
                                            onChange={(e) => onChange({...value, to: e.target.value})}/></label>
                </>
            )}
        </div>
    )
}

/** Shows the receipt exactly as the printer gets it (same rows), on a paper-width strip. */
export function ReceiptPreview({rows, width, onClose, onPrint}: {
    rows: Row[];
    width: number;
    onClose: () => void;
    onPrint?: () => void
}) {
    const t = useT()
    return (
        <Modal title={t('previewTitle')} onClose={onClose}>
            <div className="paper-wrap">
                <div className="paper" style={{width: `${width}ch`}}>
                    {rows.map((r, i) => {
                        switch (r.t) {
                            case 'title':
                                return <div key={i} className="c title">{r.a}</div>
                            case 'center':
                                return <div key={i} className="c">{r.a}</div>
                            case 'text':
                                return <div key={i}>{r.a}</div>
                            case 'row':
                                return <div key={i} className="r"><span>{r.a}</span><span>{r.b}</span></div>
                            case 'bold-row':
                                return <div key={i} className="r b"><span>{r.a}</span><span>{r.b}</span></div>
                            case 'rule':
                                return <hr key={i}/>
                            default:
                                return <br key={i}/>
                        }
                    })}
                </div>
            </div>
            <div className="row2">
                <button className="btn big" onClick={onClose}>{t('close')}</button>
                {onPrint &&
                    <button className="btn big primary" onClick={onPrint}><IconPrinter/>{t('printBtn')}</button>}
            </div>
        </Modal>
    )
}
