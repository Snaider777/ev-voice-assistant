import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { loadConfig } from "../../src/config/index.js";

let dir: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("EV_")) delete process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-cfg-env-"));
  fs.copyFileSync(path.resolve("config/default.json"), path.join(dir, "default.json"));
  fs.writeFileSync(
    path.join(dir, "local.json"),
    JSON.stringify({
      llm: { provider: "ollama", model: "qwen2.5", baseUrl: "http://localhost:11434/v1" },
      tts: { provider: "piper", voice: "es_MX-ald-medium", speed: 1.3, volume: 0.5 },
      wakeWord: { phrases: ["Computadora"], sensitivity: 0.7 },
      memory: { basePath: "D:/ev-mem" },
      search: { provider: "fetch" },
      profiles: [{ id: "alex", displayName: "Alex" }, { id: "sam", displayName: "Sam", permissionsMode: "NORMAL" }],
    }),
  );
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith("EV_")) delete process.env[k];
  for (const [k, v] of Object.entries(saved)) if (k.startsWith("EV_")) process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

const load = (env: Record<string, string> = {}) => {
  Object.assign(process.env, env);
  return loadConfig(path.join(dir, "default.json"));
};

describe("environment variables", () => {
  it.each([
    ["EV_LLM_API_KEY", "k", (c: ReturnType<typeof load>) => [c.llm.apiKey, c.llm.provider, c.llm.model], ["k", "ollama", "qwen2.5"]],
    ["EV_LLM_MODEL", "llama3", (c: ReturnType<typeof load>) => [c.llm.model, c.llm.provider, c.llm.baseUrl], ["llama3", "ollama", "http://localhost:11434/v1"]],
    ["EV_LLM_PROVIDER", "gemini", (c: ReturnType<typeof load>) => [c.llm.provider, c.llm.model], ["gemini", "qwen2.5"]],
    ["EV_TTS_PROVIDER", "windows-tts", (c: ReturnType<typeof load>) => [c.tts.provider, c.tts.voice, c.tts.speed], ["windows-tts", "es_MX-ald-medium", 1.3]],
    ["EV_TTS_VOICE", "otra", (c: ReturnType<typeof load>) => [c.tts.voice, c.tts.provider], ["otra", "piper"]],
    ["EV_SPEECH_VOLUME", "0.2", (c: ReturnType<typeof load>) => [c.tts.volume, c.tts.speed], [0.2, 1.3]],
    ["EV_WAKE_WORD_SENSITIVITY", "0.3", (c: ReturnType<typeof load>) => [c.wakeWord.sensitivity, c.wakeWord.phrases], [0.3, ["Computadora"]]],
    ["EV_WAKE_WORDS", "EV, Hola EV", (c: ReturnType<typeof load>) => [c.wakeWord.phrases, c.wakeWord.sensitivity], [["EV", "Hola EV"], 0.7]],
    ["EV_MEMORY_ENABLED", "false", (c: ReturnType<typeof load>) => [c.memory.enabled, c.memory.basePath], [false, "D:/ev-mem"]],
    ["EV_SEARCH_API_KEY", "s", (c: ReturnType<typeof load>) => [c.search.apiKey, c.search.provider], ["s", "fetch"]],
    ["EV_WEATHER_PLACE", "Madrid", (c: ReturnType<typeof load>) => [c.weather.defaultPlace], ["Madrid"]],
  ])("%s changes only its own setting", (name, value, read, expected) => {
    expect(read(load({ [name]: value }))).toEqual(expected);
  });

  it("EV_PERMISSIONS_MODE applies to profiles without their own mode", () => {
    const cfg = load({ EV_PERMISSIONS_MODE: "safe" });
    expect(cfg.profiles.map((p) => p.permissionsMode)).toEqual(["SAFE", "NORMAL"]);
  });

  it("EV_LLM_FALLBACKS keeps the colon of model tags", () => {
    expect(load({ EV_LLM_FALLBACKS: "ollama:qwen2.5:7b, gemini:gemini-2.5-flash" }).llm.fallbacks).toEqual([
      { provider: "ollama", model: "qwen2.5:7b" },
      { provider: "gemini", model: "gemini-2.5-flash" },
    ]);
  });

  it("empty variables, as copied from .env.example, change nothing", () => {
    expect(load({ EV_LLM_API_KEY: "", EV_LLM_BASE_URL: " ", EV_WAKE_WORDS: "," })).toEqual(load());
  });

  it("invalid values name the setting, never its value", () => {
    expect(() => load({ EV_WAKE_WORD_SENSITIVITY: "mucha", EV_LLM_PROVIDER: "sk-secret" })).toThrow(/^CONFIG_INVALID(?!.*sk-secret).*llm\.provider/);
  });
});

describe("files that cannot be used say which one and where", () => {
  const local = (text: string) => fs.writeFileSync(path.join(dir, "local.json"), text);

  it("accepts a byte order mark, as Notepad and PowerShell write it", () => {
    local(`\uFEFF${JSON.stringify({ language: "en" })}`);
    expect(load().language).toBe("en");
  });
  it("names the file and the line, and never quotes its content", () => {
    local('{\n  "language": "es",\n}');
    expect(() => load()).toThrow(/local\.json no es un JSON válido \(línea 3, columna 1\)/);
    local('{ "llm": { "apiKey": "sk-secret" }, "debugLogging": tru }');
    expect(() => load()).toThrow(/^CONFIG_INVALID(?!.*(?:sk-secret|tru\b)).*local\.json/);
  });
  it.each(["null", "[]", '"hola"', ""])("a file that holds %j instead of settings is named too", (text) => {
    local(text);
    expect(() => load()).toThrow(/^CONFIG_INVALID.*local\.json/);
  });
  it.each(["127.0.0.1:11434/v1", "localhost:11434/v1", "http://"])("the address %s names its setting", (url) => {
    expect(() => load({ EV_LLM_BASE_URL: url })).toThrow(/llm\.baseUrl: debe ser una dirección completa/);
  });
  it("an empty address keeps the usual one of the provider", () => {
    local(JSON.stringify({ llm: { provider: "ollama", model: "m", baseUrl: "" } }));
    expect(load().llm.baseUrl).toBe("");
  });
});

it("copying both example files keeps the model of local.json", () => {
  const example = dotenv.parse(fs.readFileSync(path.resolve(".env.example"), "utf-8"));
  fs.copyFileSync(path.resolve("config/local.example.json"), path.join(dir, "local.json"));
  const { llm } = load(example);
  expect([llm.provider, llm.model, llm.fallbacks.length]).toEqual(["ollama", "qwen2.5:7b", 1]);
});

it("the shipped configuration searches the real web", () => {
  process.env.EV_LOCAL_CONFIG = "none";
  expect(loadConfig(path.resolve("config/default.json")).search.provider).toBe("fetch");
  expect(() => JSON.parse(fs.readFileSync(path.resolve("config/local.example.json"), "utf-8"))).not.toThrow();
});
