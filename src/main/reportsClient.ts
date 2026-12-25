import {Worker} from 'node:worker_threads'
import workerPath from './reportsWorker?modulePath'
import type {Report} from '../shared/types'
import {dbPath} from './db'

/** Talks to the reports worker thread (started on first use, kept for the session). */
let worker: Worker | null = null
let nextId = 1
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

function get(): Worker {
    if (worker) return worker
    const w = new Worker(workerPath)
    w.on('message', (m: { id?: number; ok?: boolean; result?: unknown; error?: string }) => {
        if (m.id === undefined) return
        const p = waiting.get(m.id)
        waiting.delete(m.id)
        if (m.ok) p?.resolve(m.result); else p?.reject(new Error(m.error ?? 'Report failed'))
    })
    const fail = (e: Error): void => {
        for (const p of waiting.values()) p.reject(e)
        waiting.clear()
        worker = null
    }
    w.on('error', fail)
    w.on('exit', () => fail(new Error('Report failed')))
    worker = w
    return w
}

function ask<T>(job: Record<string, unknown>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const id = nextId++
        waiting.set(id, {resolve: resolve as (v: unknown) => void, reject})
        get().postMessage({...job, id, file: dbPath()})
    })
}

export const runReport = (from: number, to: number): Promise<Report> => ask<Report>({kind: 'report', from, to})
export const runCsv = (from: number, to: number, out: string): Promise<number> => ask<number>({kind: 'csv', from, to, out})

/** Closes the worker's connection (before a restore replaces the file, and on quit). */
export async function shutdownReports(): Promise<void> {
    const w = worker
    if (!w) return
    worker = null
    await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000)
        w.once('message', () => {
            clearTimeout(t)
            resolve()
        })
        w.postMessage({kind: 'close'})
    })
    await w.terminate()
}
