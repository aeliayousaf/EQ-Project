/**
 * Preload script — runs before the renderer, with access to a subset of Node/Electron APIs.
 * contextBridge can expose safe IPC here if you add features later.
 * This app keeps all audio logic in the renderer using Web APIs only.
 */

const { contextBridge } = require('electron');

// Example: expose a version string for debugging (optional, harmless)
contextBridge.exposeInMainWorld('appInfo', {
  name: 'Live EQ Visualizer',
});
