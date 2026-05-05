/**
 * Preload script — runs before the renderer, with access to a subset of Node/Electron APIs.
 * Exposes a small bridge for desktop audio source listing (screen/window loopback).
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appInfo', {
  name: 'Live EQ Visualizer',
});

contextBridge.exposeInMainWorld('desktopAudio', {
  /** @returns {Promise<{ id: string, name: string, thumbnailDataUrl: string }[]>} */
  getSources: () => ipcRenderer.invoke('desktop-audio:get-sources'),
});
