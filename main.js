/**
 * Electron main process — creates the app window and loads the renderer.
 * Security: context isolation on, Node integration off; UI runs in the sandboxed renderer.
 */

const path = require('path');
const { app, BrowserWindow, session, ipcMain, desktopCapturer } = require('electron');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1650,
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
  // Allow mic / camera and screen/window capture prompts from the renderer.
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    const ok = permission === 'media' || permission === 'display-capture';
    callback(ok);
  });

  /**
   * List screens/windows for loopback-style capture (renderer uses source id with getUserMedia).
   */
  ipcMain.handle('desktop-audio:get-sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      fetchWindowIcons: false,
      // Keep payload smaller so modal population is more reliable.
      thumbnailSize: { width: 200, height: 112 },
    });
    return sources.map((s) => ({
      id: s.id,
      name: s.name,
      thumbnailDataUrl: s.thumbnail ? s.thumbnail.toDataURL() : '',
    }));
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
