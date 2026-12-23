import { describe, it, expect } from "vitest";
import { loadConfig } from "../../src/config/index.js";
import { createLogger } from "../../src/logging/index.js";
import { UserRegistry } from "../../src/core/users/registry.js";
import { createPrimaryProfile, createSecondaryProfile } from "../../src/core/users/defaults.js";
import { SessionManager } from "../../src/core/users/session.js";
import { PronunciationDictionary } from "../../src/core/users/pronunciation.js";
import { MemoryStore } from "../../src/core/memory/store.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createGetTimeTool } from "../../src/tools/builtins.js";
import { PermissionManager } from "../../src/core/permissions/manager.js";
import { MockLLMProvider } from "../../src/providers/llm/mock.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createBrowserTools } from "../../src/tools/browser/tools.js";
import { MockSearchProvider } from "../../src/providers/search/mock.js";
import { WebFetcher } from "../../src/tools/web/fetcher.js";
import { WebResearchService } from "../../src/tools/web/research.js";
import { Assistant } from "../../src/core/assistant/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeAssistantWithBrowser() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-browser-"));
  const config = loadConfig(path.resolve("config/default.json"));
  (config as any).memory.basePath = base;
  (config as any).browser.profileBase = path.join(base, "browser");
  const logger = createLogger({ debugEnabled: false });
  const users = new UserRegistry();
  users.register(createPrimaryProfile());
  users.register(createSecondaryProfile());
  const sessions = new SessionManager();
  const pron = new PronunciationDictionary();
  const memory = new MemoryStore({ basePath: base });
  const browser = new MockBrowserService((config as any).browser.profileBase);
  const searchProvider = new MockSearchProvider();
  const fetcher = new WebFetcher();
  const research = new WebResearchService({ searchProvider, fetcher, logger });
  const tools = new ToolRegistry();
  tools.register(createGetTimeTool());
  const bTools = createBrowserTools(browser, () => sessions.getActiveUserId());
  for (const t of Object.values(bTools)) tools.register(t as never);
  const pm = new PermissionManager();
  const llm = new MockLLMProvider({ defaultResponse: "Respuesta." });
  const assistant = new Assistant({ config, logger, llm, users, sessions, memory, tools, permissions: pm, pronunciation: pron, webResearch: research, browser });
  return { assistant, browser, base, sessions };
}

describe("Browser integration — FASE 4 §24 §25", () => {
  it("EV, abre el navegador y busca X — uses active user's isolated profile", async () => {
    const { assistant, browser, base } = makeAssistantWithBrowser();
    await assistant.handleText("EV, soy Alex");
    let res = await assistant.handleText("EV, abre el navegador");
    expect(res.usedTool).toBe("open_browser");
    expect(browser.isOpen("alex")).toBe(true);
    expect(browser.isOpen("sam")).toBe(false);
    expect(res.text).toMatch(/Listo, ya te abr/i);

    res = await assistant.handleText("EV, abre el navegador y busca tutoriales de React");
    expect(res.usedTool).toBe("browser_search_and_open");
    expect(await browser.getCurrentUrl("alex")).toContain("google.com/search");
    expect(browser.isOpen("sam")).toBe(false);

    // Sam uses separate profile
    await assistant.handleText("EV, cambia a Sam");
    res = await assistant.handleText("EV, abre el navegador");
    // Sam is SAFE: EV asks before any external action
    expect(browser.isOpen("sam")).toBe(false);
    await assistant.handleText("sí");
    expect(browser.isOpen("sam")).toBe(true);
    expect(await browser.getCurrentUrl("sam")).toContain("about:blank");
    // Alex's page still is Google search, not sam's blank
    expect(await browser.getCurrentUrl("alex")).toContain("google.com/search");

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, abre YouTube / GitHub / Google", async () => {
    const { assistant, browser, base } = makeAssistantWithBrowser();
    await assistant.handleText("EV, soy Sam");
    await assistant.handleText("EV, abre YouTube");
    await assistant.handleText("sí");
    expect(await browser.getCurrentUrl("sam")).toBe("https://www.youtube.com");
    await assistant.handleText("EV, abre GitHub");
    await assistant.handleText("sí");
    expect(await browser.getCurrentUrl("sam")).toBe("https://github.com");
    await assistant.handleText("EV, abre Google");
    await assistant.handleText("sí");
    expect(await browser.getCurrentUrl("sam")).toBe("https://www.google.com");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, abre una pestaña nueva / entra a URL", async () => {
    const { assistant, browser, base } = makeAssistantWithBrowser();
    await assistant.handleText("EV, soy Alex");
    await assistant.handleText("EV, abre el navegador");
    let res = await assistant.handleText("EV, abre una pestaña nueva");
    expect(res.usedTool).toBe("open_tab");
    const tabs = await browser.listTabs("alex");
    expect(tabs.length).toBe(2);

    res = await assistant.handleText("EV, entra a https://example.com/page");
    expect(await browser.getCurrentUrl("alex")).toBe("https://example.com/page");

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("browser profile isolation — personal profile is NOT the shipped default §25 §26", async () => {
    const { assistant, base } = makeAssistantWithBrowser();
    // El valor por defecto del repositorio es aislado; el perfil personal solo se activa con EV_ALLOW_PERSONAL_BROWSER=true
    const shipped = JSON.parse(fs.readFileSync(path.resolve("config/default.json"), "utf-8"));
    expect(shipped.browser.allowPersonalBrowser).toBe(false);
    void loadConfig;
    await assistant.handleText("EV, soy Alex");
    await assistant.handleText("EV, abre el navegador");
    const dir = (assistant as unknown as { browser: MockBrowserService }).browser?.getProfileDir("alex");
    // Should be under data/browser/alex, not personal
    expect(dir).toContain("browser");
    expect(dir).toContain("alex");
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("permissions: browser LOW allowed in NORMAL, MEDIUM requires ask in SAFE", async () => {
    const pm = new PermissionManager();
    expect(pm.canExecute("LOW", { mode: "NORMAL" })).toBe("allow");
    expect(pm.canExecute("LOW", { mode: "SAFE" })).toBe("ask");
    expect(pm.canExecute("MEDIUM", { mode: "NORMAL" })).toBe("ask");
    // Alex (NORMAL) opens the browser directly; Sam (SAFE) is asked first
  });

  it("voice-like: Hola EV, abre GitHub via VoicePipeline", async () => {
    const { assistant, browser, base } = makeAssistantWithBrowser();
    const { MockWakeWordDetector } = await import("../../src/voice/wakeword/detector.js");
    const { MockSTTProvider } = await import("../../src/providers/stt/mock.js");
    const { MockTTSProvider } = await import("../../src/providers/tts/mock.js");
    const { VoicePipeline } = await import("../../src/voice/pipeline.js");
    const { createLogger: mkLogger } = await import("../../src/logging/index.js");
    const logger = mkLogger({ debugEnabled: false });
    const config = loadConfig(path.resolve("config/default.json"));
    const wake = new MockWakeWordDetector(config.wakeWord.phrases, config.wakeWord.sensitivity);
    const stt = new MockSTTProvider();
    const tts = new MockTTSProvider();
    const pipeline = new VoicePipeline({ logger, assistant, wakeWordDetector: wake, sttProvider: stt, ttsProvider: tts, pronunciation: new PronunciationDictionary() });

    await pipeline.handleVoiceText("EV, soy Alex");
    const res = await pipeline.handleVoiceText("Hola EV, abre GitHub");
    expect(res).not.toBeNull();
    expect(await browser.getCurrentUrl("alex")).toBe("https://github.com");

    fs.rmSync(base, { recursive: true, force: true });
  });

  it("EV, reproduce Ojitos Lindos (Spotify por defecto) y controles de pausa/play", async () => {
    const { assistant, browser, base } = makeAssistantWithBrowser();
    await assistant.handleText("EV, soy Alex");
    let res = await assistant.handleText("EV, reproduce Ojitos Lindos");
    expect(res.usedTool).toBe("play_music");
    expect(res.text).toContain("Reproduciendo");
    expect(res.text).toContain("Spotify");

    res = await assistant.handleText("EV, pon pausa");
    expect(res.usedTool).toBe("pause_music");
    expect(res.text).toContain("Pausé la música en Spotify");

    res = await assistant.handleText("EV, dale play");
    expect(res.usedTool).toBe("resume_music");
    expect(res.text).toContain("Reanudando la música en Spotify");

    res = await assistant.handleText("EV, pon Ojitos Lindos en YouTube");
    expect(res.text).toContain("YouTube");
    expect(await browser.getCurrentUrl("alex")).toContain("youtube.com/watch");

    fs.rmSync(base, { recursive: true, force: true });
  });
});
