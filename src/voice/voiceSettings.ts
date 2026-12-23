import { z } from "zod";
import { OwnedJsonStore } from "../tools/productivity/jsonStore.js";
import { MAX_CALLS } from "./learnedCalls.js";

const schema = z.object({
  /** Null: the default of Windows, changing by itself when it is mute. */
  microphone: z.string().max(300).nullable().default(null),
  /** How the recognizer writes "Oye EV" when the people of this house say it. */
  calls: z.array(z.string().max(60)).max(MAX_CALLS).default([]),
});
export type VoiceSettings = z.output<typeof schema>;

/** It belongs to the PC and not to a person: EV hears its name before knowing who speaks (§54, SYSTEM). */
const OWNER = "system";

export class VoiceSettingsStore {
  private readonly store: OwnedJsonStore<VoiceSettings>;

  constructor(dir: string) {
    this.store = new OwnedJsonStore(dir, "voice.json", schema as z.ZodType<VoiceSettings>);
  }

  /** An unreadable file gives the default settings: EV must be able to hear anyway. */
  read(): VoiceSettings {
    try {
      return this.store.read(OWNER)[0] ?? schema.parse({});
    } catch {
      return schema.parse({});
    }
  }

  update(changes: Partial<VoiceSettings>): void {
    this.store.write(OWNER, [{ ...this.read(), ...changes }]);
  }
}
