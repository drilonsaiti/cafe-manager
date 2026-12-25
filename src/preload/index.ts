import {contextBridge, ipcRenderer} from 'electron'
import {CHANNELS} from '../shared/channels'

const allowed = new Set<string>(CHANNELS)

contextBridge.exposeInMainWorld('api', {
    call: (name: string, ...args: unknown[]) =>
        allowed.has(name) ? ipcRenderer.invoke(name, ...args) : Promise.reject(new Error('Blocked request'))
})
