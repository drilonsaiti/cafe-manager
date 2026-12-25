import {parentPort} from 'node:worker_threads'
import Database from 'better-sqlite3'
import {buildReport, writeCsv} from './reports'

/**
 * Runs reports and CSV exports on its own read-only connection, in a worker thread. The main process keeps
 * answering taps on the order screen while a long report or a year-long export is running.
 * (WAL mode lets this reader work alongside the writer; each report reads one consistent snapshot.)
 */
export type ReportJob =
    | { id: number; kind: 'report'; file: string; from: number; to: number }
    | { id: number; kind: 'csv'; file: string; from: number; to: number; out: string }

let conn: { file: string; db: Database.Database } | null = null
const open = (file: string): Database.Database => {
    if (conn?.file !== file) {
        conn?.db.close()
        const db = new Database(file, {readonly: true, fileMustExist: true})
        db.pragma('busy_timeout = 3000')
        db.pragma('trusted_schema = OFF')
        conn = {file, db}
    }
    return conn.db
}

parentPort?.on('message', (job: ReportJob | { kind: 'close' }) => {
    if (job.kind === 'close') {
        conn?.db.close()
        conn = null
        parentPort?.postMessage({kind: 'closed'})
        return
    }
    try {
        const db = open(job.file)
        const result = job.kind === 'report' ? buildReport(db, job.from, job.to) : writeCsv(db, job.from, job.to, job.out)
        parentPort?.postMessage({id: job.id, ok: true, result})
    } catch (e) {
        parentPort?.postMessage({id: job.id, ok: false, error: (e as Error).message})
    }
})
