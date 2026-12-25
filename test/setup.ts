import {vi} from 'vitest'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

/** A fresh data folder per test file; Electron is replaced by the few calls the core makes. */
export const dataDir = mkdtempSync(join(tmpdir(), 'cafe-test-'))

export const electronMock = {
    app: {getPath: () => dataDir, relaunch: vi.fn(), exit: vi.fn(), isPackaged: false},
    BrowserWindow: {getAllWindows: () => []},
    dialog: {
        showSaveDialog: vi.fn(async (): Promise<{ canceled: boolean; filePath?: string }> => ({canceled: true})),
        showOpenDialog: vi.fn(async (): Promise<{ canceled: boolean; filePaths: string[] }> => ({canceled: true, filePaths: []})),
        showMessageBox: vi.fn(async (): Promise<{ response: number }> => ({response: 0}))
    }
}
