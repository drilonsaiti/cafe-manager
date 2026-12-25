// Makes sure the Electron binary is downloaded (install scripts are off, see .npmrc).
// Requiring the electron package returns the path of the binary and downloads it first when it is missing.
try {
    const exe = require('electron')
    console.log('Electron ready: ' + exe)
} catch (e) {
    console.error(e.message)
    console.error('If a firewall blocks the download, set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ and run again.')
    process.exit(1)
}
