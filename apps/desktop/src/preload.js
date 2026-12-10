"use strict";
// Preload (compatible con sandbox): expone a la interfaz una API mínima.
// Nunca expone ipcRenderer directamente; el proceso principal valida cada argumento.
const { contextBridge, ipcRenderer } = require("electron");

const EVENT_CHANNEL = "ev:event";

contextBridge.exposeInMainWorld("ev", {
  /** Suscribe a eventos del motor ({ type: "status" | "heard" | "response" | "nowPlaying" | "activity" | "mode", ... }). Devuelve una función para cancelar. */
  onEvent(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(EVENT_CHANNEL, listener);
    return () => ipcRenderer.removeListener(EVENT_CHANNEL, listener);
  },
  /** Envía un comando de texto en español al motor. Resuelve { ok: true } o { ok: false, error }. */
  sendText: (text) => ipcRenderer.invoke("ev:sendText", text),
  /** Cambia el modo de la ventana: "compact" | "expanded". Resuelve el modo aplicado. */
  setMode: (mode) => ipcRenderer.invoke("ev:setMode", mode),
  toggleAlwaysOnTop: () => ipcRenderer.invoke("ev:toggleAlwaysOnTop"),
  getAlwaysOnTop: () => ipcRenderer.invoke("ev:getAlwaysOnTop"),
  /** Perfiles configurados ({ id, name, spoken }) y ruta del avatar. */
  getAppInfo: () => ipcRenderer.invoke("ev:getAppInfo"),
  minimize: () => ipcRenderer.send("ev:minimize"),
  hide: () => ipcRenderer.send("ev:hide"),
});
