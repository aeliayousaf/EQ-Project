/**
 * Electron main process — creates the app window and loads the renderer.
 * Security: context isolation on, Node integration off; UI runs in the sandboxed renderer.
 */

const path = require('path');
const { app, BrowserWindow, session } = require('electron');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 650,
    title: 'Live EQ Visualizer',
    backgroundColor: '#0a0a0f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  // Allow getUserMedia (microphone) from the renderer when Chromium asks Electron.
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const ok = permission === 'media';
    callback(ok);
  });

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
