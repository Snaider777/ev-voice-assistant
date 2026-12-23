import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { createReminderAnnouncer } from "../../src/bootstrap/reminders.js";
import { loadConfig } from "../../src/config/index.js";
import { Assistant } from "../../src/core/assistant/index.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { SessionManager } from "../../src/core/users/session.js";
import { createLogger } from "../../src/logging/index.js";
import type { ChatResponse, LLMProvider } from "../../src/providers/llm/types.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import type { DesktopEvent } from "../../src/ui/desktopBridge.js";
import { Conversation } from "../../src/voice/conversation.js";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-conv-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The real assistant behind the real conversation; only the model and the tool are fake. */
function setup(chat: LLMProvider["chat"]) {
  const config = loadConfig(path.resolve("config/default.json"));
  const logger = createLogger({ level: "error" });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const tools = new ToolRegistry();
  const publish = vi.fn(async () => ({ success: true as const, output: { ok: true } }));
  tools.register({
    name: "submit_form",
    description: "Publica",
    inputSchema: z.object({}),
    riskLevel: "HIGH",
    confirmation: () => "Voy a publicarlo. ¿Lo publico?",
    describe: () => "Lo publiqué.",
    execute: publish,
  });
  const pronunciation = new PronunciationDictionary();
  const assistant = new Assistant({
    config, logger, llm: { name: "fake", chat }, users, tools, pronunciation,
    sessions: new SessionManager(), memory: new MemoryStore({ basePath: dir }), permissions: new PermissionManager(),
  });
  const events: DesktopEvent[] = [];
  const conversation = new Conversation({ assistant, users, pronunciation, settings: config.voice, emit: (e) => events.push(e), logger, onShutdown: () => {} });
  const pending = () => events.flatMap((e) => (e.type === "confirmation" ? [e.pending] : [])).at(-1);
  const responses = () => events.flatMap((e) => (e.type === "response" ? [e.text] : []));
  return { conversation, events, publish, pending, responses };
}

const callsTool = async (): Promise<ChatResponse> => ({ content: "", toolCalls: [{ id: "1", name: "submit_form", arguments: {} }] });

describe("window buttons with the real assistant", () => {
  it("the question reaches the window and its button runs the action once", async () => {
    const t = setup(callsTool);
    await t.conversation.handleTyped("soy Alex");
    await t.conversation.handleTyped("el formulario del curso ya está completo, mándalo");
    const question = t.pending()!;
    expect(question.message).toContain("¿Lo publico?");
    expect(t.publish).not.toHaveBeenCalled();
    await t.conversation.confirm(question.id, true);
    await t.conversation.confirm(question.id, true);
    expect(t.publish).toHaveBeenCalledTimes(1);
    expect(t.pending()).toBeNull();
  });

  it("a question of Alex cannot be answered from Sam's session", async () => {
    const t = setup(callsTool);
    await t.conversation.handleTyped("soy Alex");
    await t.conversation.handleTyped("el formulario del curso ya está completo, mándalo");
    const question = t.pending()!;
    await t.conversation.handleTyped("soy Sam");
    expect(t.pending()).toBeNull();
    await t.conversation.confirm(question.id, true);
    await t.conversation.handleTyped("sí");
    expect(t.publish).not.toHaveBeenCalled();
  });

  it("a question asked in the sentence that changes the profile reaches the window after the change", async () => {
    const t = setup(callsTool);
    await t.conversation.handleTyped("soy Alex");
    t.events.length = 0;
    await t.conversation.handleTyped("soy Sam, el formulario del curso ya está completo, mándalo");
    const change = t.events.findIndex((e) => e.type === "status" && e.status.activeUserId === "sam");
    const card = t.events.findIndex((e) => e.type === "confirmation" && e.pending !== null);
    expect(t.events[card]).toMatchObject({ userId: "sam" });
    expect(change).toBeGreaterThanOrEqual(0);
    expect(change).toBeLessThan(card);
  });

  it("a reminder waits while a question is open, so 'vale' never answers the wrong one", async () => {
    const t = setup(callsTool);
    await t.conversation.handleTyped("soy Alex");
    await t.conversation.handleTyped("el formulario del curso ya está completo, mándalo");
    const announce = createReminderAnnouncer({ conversation: t.conversation, getActiveUserId: () => "alex", getProfile: () => createPrimaryProfile() });
    const now = new Date().toISOString();
    const reminder = { id: "r", ownerId: "alex", text: "sacar la basura", dueAt: now, createdAt: now };
    expect(announce(reminder)).toBe(false);
    expect(t.responses().join(" ")).not.toContain("basura");
    await t.conversation.handleTyped("no");
    expect(announce(reminder)).toBe(true);
    expect(t.responses().at(-1)).toContain("sacar la basura");
  });

  it("stop cancels the request to the model", async () => {
    let signal: AbortSignal | undefined;
    const t = setup((request) => {
      signal = request.signal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    await t.conversation.handleTyped("soy Alex");
    const before = t.responses().length;
    const turn = t.conversation.handleTyped("explícame la fotosíntesis con detalle");
    await vi.waitFor(() => expect(signal).toBeDefined());
    await t.conversation.stop();
    await turn;
    expect(signal!.aborted).toBe(true);
    expect(t.responses()).toHaveLength(before);
  });
});
