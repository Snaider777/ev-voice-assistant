/**
 * System tray abstraction §42 — EV vive en bandeja.
 * Mock for tests/CI; real Electron/Tauri tray would implement same interface.
 */

export type TrayAction =
  | "start"
  | "pause_listening"
  | "resume_listening"
  | "open_ui"
  | "switch_user"
  | "settings"
  | "exit";

export interface TrayStatus {
  isListening: boolean;
  currentUser: string | null;
  microphone: "ok" | "muted" | "error";
  browser: "closed" | "open";
}

export interface SystemTray {
  readonly name: string;
  getStatus(): TrayStatus;
  setListening(enabled: boolean): void;
  setCurrentUser(userId: string | null): void;
  setMicrophone(status: TrayStatus["microphone"]): void;
  setBrowser(status: TrayStatus["browser"]): void;
  onAction(cb: (action: TrayAction, payload?: string) => void): () => void;
  trigger(action: TrayAction, payload?: string): void;
  getMenu(): Array<{ label: string; action: TrayAction }>;
}

export class MockSystemTray implements SystemTray {
  readonly name = "mock-tray";
  private status: TrayStatus = { isListening: true, currentUser: null, microphone: "ok", browser: "closed" };
  private listeners: Array<(a: TrayAction, p?: string) => void> = [];

  getStatus(): TrayStatus {
    return { ...this.status };
  }
  setListening(enabled: boolean): void {
    this.status.isListening = enabled;
  }
  setCurrentUser(userId: string | null): void {
    this.status.currentUser = userId;
  }
  setMicrophone(s: TrayStatus["microphone"]): void {
    this.status.microphone = s;
  }
  setBrowser(s: TrayStatus["browser"]): void {
    this.status.browser = s;
  }
  onAction(cb: (a: TrayAction, p?: string) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }
  trigger(action: TrayAction, payload?: string): void {
    for (const cb of this.listeners) cb(action, payload);
  }
  getMenu(): Array<{ label: string; action: TrayAction }> {
    return [
      { label: this.status.isListening ? "Pausar escucha" : "Reanudar escucha", action: this.status.isListening ? "pause_listening" : "resume_listening" },
      { label: "Abrir EV", action: "open_ui" },
      { label: `Usuario: ${this.status.currentUser ?? "ninguno"}`, action: "switch_user" },
      { label: "Configuración", action: "settings" },
      { label: "Salir", action: "exit" },
    ];
  }
}
