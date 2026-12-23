import type { Logger } from "../logging/index.js";
import type { DesktopEvent, EngineInfo, SnapshotTopic, UIAction } from "../ui/desktopBridge.js";
import type { Conversation } from "../voice/conversation.js";
import type { Snapshots } from "./snapshots.js";

export interface BridgeActionDeps {
  conversation: Pick<Conversation, "handleTyped" | "confirm" | "stop" | "setPaused" | "sendState" | "close">;
  snapshots: Pick<Snapshots, "list" | "remove">;
  getActiveUserId: () => string | null;
  emit: (event: DesktopEvent) => void;
  sendEngineInfo: () => void;
  /** The track of the active user, for a window that has just connected. */
  sendNowPlaying: () => void;
  logger: Logger;
}

/** Runs what the window asks for. The packet was already validated by the bridge. */
export async function handleUIAction(action: UIAction, deps: BridgeActionDeps): Promise<void> {
  const { conversation, emit } = deps;
  switch (action.type) {
    case "command":
      return conversation.handleTyped(action.text);
    case "confirm":
      return conversation.confirm(action.id, action.accept);
    case "stop":
      return conversation.stop();
    case "pause":
      return conversation.setPaused(action.paused);
    case "query":
      return sendSnapshot(action.topic, deps);
    case "delete": {
      // The owner is whoever is active now, never something the packet says
      const userId = deps.getActiveUserId();
      let removed = false;
      if (userId) {
        try {
          removed = await deps.snapshots.remove(action.topic, action.id, userId);
        } catch (e) {
          deps.logger.warn("Delete from the window failed", { topic: action.topic, error: (e as Error).message });
        }
      }
      emit({ type: "activity", text: removed ? "Eliminado" : "No pude eliminar ese elemento" });
      return sendSnapshot(action.topic, deps);
    }
    case "hello":
      deps.sendEngineInfo();
      conversation.sendState();
      return deps.sendNowPlaying();
    case "ping":
      return; // The bridge already noted that the window is there
    case "shutdown":
      return conversation.close();
  }
}

function sendSnapshot(topic: SnapshotTopic, deps: BridgeActionDeps): void {
  const userId = deps.getActiveUserId();
  let items: ReturnType<Snapshots["list"]> = [];
  try {
    if (userId) items = deps.snapshots.list(topic, userId);
  } catch (e) {
    deps.logger.warn("Could not read the data for the window", { topic, error: (e as Error).message });
    deps.emit({ type: "activity", text: "No pude leer esos datos" });
    return;
  }
  deps.emit({ type: "snapshot", topic, userId, items });
}

/** Sends the engine state every few seconds and at once when it changes. */
export class EngineHeartbeat {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly read: () => EngineInfo,
    private readonly emit: (event: DesktopEvent) => void,
    private readonly intervalMs = 5000,
  ) {}

  start(): void {
    this.send();
    this.timer = setInterval(() => this.send(), this.intervalMs);
    this.timer.unref();
  }

  send(): void {
    this.emit({ type: "engine", engine: this.read() });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
