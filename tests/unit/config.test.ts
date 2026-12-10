import { describe, it, expect } from "vitest";
import { loadConfig, AppConfigSchema } from "../../src/config/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

describe("config", () => {
  it("default config validates", () => {
    const backup = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.startsWith("EV_")) delete process.env[k];
    process.env["EV_LOCAL_CONFIG"] = "none";
    const cfg = loadConfig(path.resolve("config/default.json"));
    expect(cfg.llm.provider).toBe("mock");
    expect(cfg.users).toEqual(expect.arrayContaining(["alex", "sam"]));
    expect(() => AppConfigSchema.parse(cfg)).not.toThrow();
    // restore
    for (const k of Object.keys(process.env)) if (k.startsWith("EV_")) delete process.env[k];
    for (const [k, v] of Object.entries(backup)) if (k.startsWith("EV_") && v !== undefined) process.env[k] = v;
  });

  it("config/local.json (ignored by git) overrides profiles and personal settings", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ev-cfg-local-"));
    fs.copyFileSync(path.resolve("config/default.json"), path.join(tmp, "default.json"));
    fs.writeFileSync(path.join(tmp, "local.json"), JSON.stringify({
      timeZone: "America/Mexico_City",
      locale: "es-MX",
      profiles: [{ id: "ana", displayName: "Ana", persona: "contexto privado" }],
      music: { playlists: { ana: "https://open.spotify.com/playlist/0AbCdEfGhIjKlMnOpQrStU" } },
    }));
    const prev = process.env["EV_LOCAL_CONFIG"];
    delete process.env["EV_LOCAL_CONFIG"];
    try {
      const cfg = loadConfig(path.join(tmp, "default.json"));
      expect(cfg.users).toEqual(["ana"]);
      expect(cfg.profiles[0]!.persona).toBe("contexto privado");
      expect(cfg.timeZone).toBe("America/Mexico_City");
      expect(cfg.locale).toBe("es-MX");
      expect(cfg.music.playlists["ana"]).toContain("open.spotify.com");
      expect(cfg.music.defaultPlatform).toBe("spotify");
    } finally {
      if (prev === undefined) delete process.env["EV_LOCAL_CONFIG"];
      else process.env["EV_LOCAL_CONFIG"] = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("default config ships only neutral example data", () => {
    const raw = fs.readFileSync(path.resolve("config/default.json"), "utf-8");
    const cfg = JSON.parse(raw);
    expect(cfg.profiles.map((p: { id: string }) => p.id)).toEqual(["alex", "sam"]);
    expect(cfg.music.playlists).toEqual({});
    expect(cfg.assistant.sharedContext).toBe("");
  });

  it("env overrides", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ev-cfg-"));
    const file = path.join(tmp, "cfg.json");
    fs.writeFileSync(file, JSON.stringify({
      llm: { provider: "mock", model: "m" },
      stt: { provider: "mock" },
      tts: { provider: "mock", voice: "default", speed: 1, pitch: 1, volume: 1 },
      wakeWord: { phrases: ["EV"], sensitivity: 0.5 },
      browser: { profileBase: "./data/browser", allowPersonalBrowser: false },
      permissions: { defaultMode: "NORMAL" },
      memory: { enabled: true, basePath: "./data/memory" },
      language: "es",
      debugLogging: false,
      autoStart: false,
      users: ["alex"],
    }));
    const prev = process.env["EV_DEBUG_LOGGING"];
    process.env["EV_DEBUG_LOGGING"] = "true";
    const cfg = loadConfig(file);
    expect(cfg.debugLogging).toBe(true);
    if (prev === undefined) delete process.env["EV_DEBUG_LOGGING"];
    else process.env["EV_DEBUG_LOGGING"] = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
