// Base Entry Studio — Electron shell.
// Boots the zero-dep HTTP server in-process, then opens a window on it.

const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

process.env.PORT = process.env.PORT || '42047'; // stay clear of the dev server's 4200
const URL = 'http://127.0.0.1:' + process.env.PORT;

require('./server.js');

function createWindow() {
    const win = new BrowserWindow({
        width: 1500,
        height: 950,
        autoHideMenuBar: true,
        icon: path.join(__dirname, 'build', 'icon.ico'),
        backgroundColor: '#eceae5',
        webPreferences: { contextIsolation: true },
    });
    // credits / external links open in the user's real browser
    win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
    win.loadURL(URL);
    // the server listens asynchronously; retry once if the window beat it
    win.webContents.on('did-fail-load', () => setTimeout(() => win.loadURL(URL), 600));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
