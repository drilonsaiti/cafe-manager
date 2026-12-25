import {app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, session} from 'electron'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {backupDir, idleMaintenance, openDb, scheduleBackups, shutdownDb} from './db'
import {initPinKey} from './pinKey'
import {shutdownPrinting} from './print'
import {shutdownReports} from './reportsClient'
import {api} from './api'
import {CHANNELS} from '../shared/channels'
import {authorize, isAppUrl, setAppUrl, setSession, validSender} from './security'

let win: BrowserWindow | null = null

function createWindow(): void {
    win = new BrowserWindow({
        width: 1366,
        height: 820,
        minWidth: 1024,
        minHeight: 640,
        show: false, // shown on ready-to-show: no white flash, no half-painted window
        backgroundColor: '#eef1f4',
        ...(app.isPackaged ? {} : {icon: join(__dirname, '../../build/icon.png')}), // installed app uses the icon embedded in the .exe
        autoHideMenuBar: true,
        webPreferences: {
            preload: join(__dirname, '../preload/index.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            spellcheck: false,
            devTools: !app.isPackaged
        }
    })
    win.once('ready-to-show', () => {
        win?.maximize();
        win?.show()
    })

    // The UI never opens other windows or navigates away from itself.
    win.webContents.setWindowOpenHandler(() => ({action: 'deny'}))
    win.webContents.on('will-navigate', (e, url) => {
        if (!isAppUrl(url)) e.preventDefault()
    })
    win.webContents.on('will-attach-webview', (e) => e.preventDefault())
    // A reload always lands on the login screen, so it must also end the session.
    win.webContents.on('did-finish-load', () => setSession(null))

    const devUrl = process.env['ELECTRON_RENDERER_URL']
    const page = join(__dirname, '../renderer/index.html')
    setAppUrl(devUrl && !app.isPackaged ? devUrl : pathToFileURL(page).href)
    if (devUrl && !app.isPackaged) win.loadURL(devUrl)
    else win.loadFile(page)
}

function registerIpc(): void {
    for (const name of CHANNELS) {
        const fn = api[name]
        ipcMain.handle(name, (e, ...args: unknown[]) => {
            if (!validSender(e)) throw new Error('Blocked request')
            authorize(name)
            return (fn as (...a: unknown[]) => unknown)(...args)
        })
    }
}

if (!app.requestSingleInstanceLock()) {
    app.quit()
} else {
    app.on('second-instance', () => {
        if (win) {
            if (win.isMinimized()) win.restore()
            win.focus()
        }
    })
    app.whenReady().then(() => {
        session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
        session.defaultSession.setPermissionCheckHandler(() => false)
        if (app.isPackaged) Menu.setApplicationMenu(null) // no View > Reload / DevTools in production

        registerIpc()
        // Start the renderer process first so it boots while the database opens. This is safe: openDb() is
        // synchronous, so no IPC request can be handled before it has finished.
        createWindow()
        try {
            openDb()
            // PIN key kept by Windows; PINs made on another PC are reset here (see pinKey.ts)
            initPinKey(join(app.getPath('userData'), 'pin.key'), safeStorage)
        } catch (e) {
            dialog.showErrorBox(
                'Café Manager cannot open its data file',
                `${(e as Error).message}\n\nYour automatic backups are in:\n${backupDir()}\nRestore one of them, or contact support. Nothing was changed.`
            )
            app.exit(1)
            return
        }
        // Non-critical work waits until the first screen is long since usable.
        setTimeout(idleMaintenance, 20_000)
        scheduleBackups()
    })
    app.on('window-all-closed', () => app.quit())
    app.on('will-quit', () => {
        shutdownPrinting()
        void shutdownReports()
        shutdownDb()
    })
}
