import { MockSystemTray } from "../tools/system/tray.js";

/** "Pausa la escucha" said to the assistant pauses the real conversation. The visible tray belongs to the desktop app. */
export class ListeningTray extends MockSystemTray {
  constructor(private readonly setPaused: (paused: boolean) => void) {
    super();
  }

  override setListening(enabled: boolean): void {
    super.setListening(enabled);
    this.setPaused(!enabled);
  }
}
