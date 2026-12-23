import type { UserPreferences } from "../users/types.js";
import { clockQuestion } from "./clock.js";
import { detectDeveloperIntent } from "./developer.js";
import { detectEverydayIntent } from "./everyday.js";
import { detectFileIntent } from "./files.js";
import { detectMessagingIntent } from "./messaging.js";
import { parseOpen } from "./open.js";
import type { IntentContext, ToolIntent } from "./types.js";
import { detectWebIntent } from "./web.js";

/**
 * Rules for requests that can only mean one thing: they answer at once and without the model.
 * Anything doubtful returns null and the model decides.
 */
export function detectToolIntent(input: string, ctx: IntentContext & { preferences?: UserPreferences } = {}): ToolIntent | null {
  if (clockQuestion(input)) return { name: "get_time", args: {} };
  return (
    detectDeveloperIntent(input) ??
    detectEverydayIntent(input, ctx) ??
    detectMessagingIntent(input) ??
    detectFileIntent(input) ??
    openByName(input) ??
    detectWebIntent(input, ctx.preferences)
  );
}

function openByName(input: string): ToolIntent | null {
  const target = parseOpen(input);
  if (target?.kind === "file") return { name: "open_file", args: { path: target.path } };
  if (target?.kind !== "unknown") return null;
  return { name: "open_file", args: { path: target.name }, fallback: { name: "launch_application", args: { appName: target.name } } };
}
