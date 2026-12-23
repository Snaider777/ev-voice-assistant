"use strict";
// Exposes a minimal API to the page. ipcRenderer itself is never exposed; the main process validates every argument.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("ev", {
  /** Engine and window events. Returns a function that unsubscribes. */
  onEvent(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("ev:event", listener);
    return () => ipcRenderer.removeListener("ev:event", listener);
  },
  /** Asks for the current state. Call it once, after onEvent. */
  ready: () => ipcRenderer.send("ev:ready"),
  getAppInfo: () => ipcRenderer.invoke("ev:getAppInfo"),
  /** Sends a UIAction (src/ui/desktopBridge.ts). `{ ok: true }` means sent, not done. */
  send: (action) => ipcRenderer.invoke("ev:send", action),
  setMode: (mode) => ipcRenderer.invoke("ev:setMode", mode),
  setPinned: (pinned) => ipcRenderer.invoke("ev:setPinned", pinned),
  setTheme: (theme) => ipcRenderer.invoke("ev:setTheme", theme),
  setShortcut: (enabled) => ipcRenderer.invoke("ev:setShortcut", enabled),
  openExternal: (url) => ipcRenderer.invoke("ev:openExternal", url),
  copy: (text) => ipcRenderer.invoke("ev:copy", text),
  minimize: () => ipcRenderer.send("ev:minimize"),
  hide: () => ipcRenderer.send("ev:hide"),
});
