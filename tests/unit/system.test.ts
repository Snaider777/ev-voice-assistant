import { afterEach, describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Allowlist } from "../../src/security/allowlist.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { createSystemTools, createDefaultSystemState, type SystemToolsDeps } from "../../src/tools/system/tools.js";
import { createAutostart, defaultStartupCommand, type CommandRunner } from "../../src/tools/system/autostart.js";
import { AppCatalog, matchApp } from "../../src/tools/system/apps.js";
import { describeSystemStatus, type StatusSource } from "../../src/tools/system/status.js";
import { LIST_APPS_SCRIPT } from "../../src/tools/system/apps.js";
import { MockSystemTray } from "../../src/tools/system/tray.js";
import { createFakeSpawn } from "../helpers/fakeSpawn.js";
import { createFakePowerShell } from "../helpers/fakePowerShell.js";

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ev-system-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(opts: { ps?: Parameters<typeof createFakePowerShell>[0]; spawnFails?: boolean; allowlist?: Allowlist; deps?: SystemToolsDeps } = {}) {
  const ps = createFakePowerShell(opts.ps);
  const spawn = createFakeSpawn({ fail: opts.spawnFails ?? false });
  const state = createDefaultSystemState();
  const tools = createSystemTools(opts.allowlist ?? new Allowlist(), state, {
    runPowerShell: ps.run, spawn: spawn.spawnImpl, platform: "win32", env: {}, exists: () => false, ...opts.deps,
  });
  const registry = new ToolRegistry();
  for (const t of Object.values(tools)) registry.register(t);
  const run = async (name: string, input: unknown) => {
    const result = await registry.execute(name, input);
    return {
      result,
      code: result.success ? "OK" : result.error.code,
      said: result.success ? tools[name]!.describe!(result.data, input) : result.error.message,
    };
  };
  return { ps, spawn, state, tools, run };
}

describe("launch_application", () => {
  it("opens a Start Menu app through its id, without a shell or arguments", async () => {
    const { run, spawn, state, tools } = setup();
    expect(tools["launch_application"]!.riskLevel).toBe("MEDIUM");
    const res = await run("launch_application", { appName: "code" });
    expect(res.said).toBe("Abriendo Visual Studio Code.");
    expect(spawn.calls).toHaveLength(1);
    expect(spawn.calls[0]!.command).toBe("explorer.exe");
    expect(spawn.calls[0]!.args).toEqual(['"shell:AppsFolder\\Microsoft.VisualStudioCode"']);
    expect(spawn.calls[0]!.options["shell"]).toBe(false);
    expect(state.lastApp).toBe("Visual Studio Code");
  });

  it("understands Spanish aliases, articles and small mistakes", async () => {
    const { run } = setup();
    expect((await run("launch_application", { appName: "notepad" })).said).toBe("Abriendo Bloc de notas.");
    expect((await run("launch_application", { appName: "la calculadora" })).said).toBe("Abriendo Calculadora.");
    expect((await run("launch_application", { appName: "calculadroa" })).said).toBe("Abriendo Calculadora.");
  });

  it("falls back to App Paths and to the built-in programs", async () => {
    const { run, spawn } = setup();
    await run("launch_application", { appName: "winword" });
    expect(spawn.calls[0]).toMatchObject({ command: "C:\\Office\\WINWORD.EXE", args: [] });

    const offline = setup({ ps: { fail: true }, deps: { env: { SystemRoot: "C:\\Windows" }, exists: (p) => p === "C:\\Windows\\notepad.exe" } });
    expect((await offline.run("launch_application", { appName: "bloc de notas" })).code).toBe("OK");
    expect(offline.spawn.calls[0]!.command).toBe("C:\\Windows\\notepad.exe");
  });

  it("never opens consoles, paths or arguments", async () => {
    const { run, spawn } = setup();
    for (const appName of ["cmd", "cmd.exe", "powershell", "terminal", "Símbolo del sistema", "regedit", "python"]) {
      expect((await run("launch_application", { appName })).code, appName).toBe("APP_NOT_ALLOWED");
    }
    for (const appName of ["C:\\evil.exe", "../evil", "code | calc", 'code "x"']) {
      expect((await run("launch_application", { appName })).code, appName).toBe("INVALID_APP_NAME");
    }
    // A console with a harmless name is filtered by its program; help files and links are not apps
    for (const appName of ["Mi consola secreta", "consola secreta", "Ayuda de Android", "Sitio web", "raro"]) {
      expect((await run("launch_application", { appName })).code, appName).not.toBe("OK");
    }
    expect(spawn.calls).toHaveLength(0);
  });

  it("says so when the app is missing, ambiguous or does not start", async () => {
    const { run, spawn } = setup();
    expect((await run("launch_application", { appName: "Fortnite" })).code).toBe("APP_NOT_FOUND");
    const several = await run("launch_application", { appName: "visual studio" });
    expect(several.code).toBe("APP_AMBIGUOUS");
    expect(several.said).toContain("Visual Studio Code, Visual Studio Installer");
    expect(spawn.calls).toHaveLength(0);
    expect((await setup({ spawnFails: true }).run("launch_application", { appName: "code" })).code).toBe("APP_NOT_AVAILABLE");
  });

  it("asks with the real name once the list is known", async () => {
    const { run, tools } = setup();
    const ask = tools["launch_application"]!.confirmation!;
    expect(ask({ appName: "notepad" })).toBe("Voy a abrir notepad. ¿Lo abro?");
    await run("launch_application", { appName: "code" });
    expect(ask({ appName: "notepad" })).toBe("Voy a abrir Bloc de notas. ¿Lo abro?");
  });

  it("reads the list again when an app is missing, but not on every request", async () => {
    let now = 0;
    const ps = createFakePowerShell();
    const catalog = new AppCatalog({ run: ps.run, env: {}, exists: () => false, now: () => now });
    const reads = () => ps.calls.filter((c) => c.script === LIST_APPS_SCRIPT).length;
    await catalog.find("code");
    await catalog.find("no existe");
    expect(reads()).toBe(1);
    now = 31_000;
    await catalog.find("no existe");
    expect(reads()).toBe(2);
  });

  it("does not guess with very short names", () => {
    expect(matchApp("ab", [{ name: "abc", appId: "x" }]).kind).toBe("none");
    expect(matchApp("", [{ name: "abc", appId: "x" }]).kind).toBe("none");
  });
});

describe("set_volume", () => {
  it("sets, raises, lowers and mutes, and reports what Windows answered", async () => {
    const { run, ps, state, tools } = setup();
    expect(tools["set_volume"]!.riskLevel).toBe("LOW");
    expect((await run("set_volume", { level: 30 })).said).toBe("Listo, el volumen quedó al 30%.");
    expect(state).toMatchObject({ volume: 30, muted: false });
    expect((await run("set_volume", { delta: -20 })).said).toBe("Listo, el volumen quedó al 10%.");
    expect((await run("set_volume", { mute: true })).said).toBe("Listo, silencié el equipo.");
    expect(ps.pc).toEqual({ level: 10, muted: true });
    await run("set_volume", { mute: false });
    expect(ps.pc.muted).toBe(false);
    expect(ps.calls.map((c) => c.env)).toEqual([
      { EV_AUDIO_OP: "set", EV_AUDIO_VALUE: "30" },
      { EV_AUDIO_OP: "delta", EV_AUDIO_VALUE: "-20" },
      { EV_AUDIO_OP: "mute" },
      { EV_AUDIO_OP: "unmute" },
    ]);
  });

  it("fails when Windows fails or does not obey", async () => {
    const broken = setup({ ps: { fail: true } });
    expect((await broken.run("set_volume", { level: 30 })).code).toBe("VOLUME_UNAVAILABLE");
    expect(broken.state.volume).toBeNull();
    const stuck = await setup({ ps: { stuck: true } }).run("set_volume", { level: 10 });
    expect(stuck.code).toBe("VOLUME_NOT_CHANGED");
    expect(stuck.said).toContain("50%");
  });

  it("rejects empty and out of range requests", async () => {
    const { run, ps } = setup();
    for (const input of [{}, { level: 101 }, { delta: -101 }, { level: "10; calc" }]) {
      expect((await run("set_volume", input)).code).toBe("INVALID_INPUT");
    }
    expect(ps.calls).toHaveLength(0);
  });
});

describe("control_media", () => {
  it("passes the action and says what happened", async () => {
    const { run, ps } = setup();
    expect((await run("control_media", { action: "next" })).said).toBe("Pasé a la siguiente.");
    expect(ps.calls[0]!.env).toEqual({ EV_MEDIA_ACTION: "next" });
    expect((await run("control_media", { action: "rm" })).code).toBe("INVALID_INPUT");
  });

  it("never claims more than the player answered", async () => {
    const answer = (media: object, action = "pause") => setup({ ps: { media } }).run("control_media", { action });
    expect((await answer({ method: "session", session: false, accepted: false })).code).toBe("NO_MEDIA_SESSION");
    expect((await answer({ method: "session", session: true, accepted: false })).code).toBe("MEDIA_REJECTED");
    expect((await answer({ method: "session", session: true, accepted: true, wasPlaying: false })).said).toBe("Ya estaba en pausa.");
    expect((await answer({ method: "key", session: false, accepted: false })).said).toContain("no puedo saber");
    expect((await answer({ nonsense: 1 })).code).toBe("MEDIA_UNAVAILABLE");
  });
});

describe("open_folder", () => {
  it("opens an allowed folder in Explorer and nothing else", async () => {
    const root = tmpDir();
    const folder = path.join(root, "Mis cosas, 2026");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(root, "nota.txt"), "x");
    const { run, spawn } = setup({ allowlist: new Allowlist({ allowedRoots: [root] }) });
    expect((await run("open_folder", { path: folder })).said).toBe("Abrí la carpeta Mis cosas, 2026.");
    expect(spawn.calls[0]).toMatchObject({ command: "explorer.exe", args: [`"${folder}"`] });
    expect(spawn.calls[0]!.options["windowsVerbatimArguments"]).toBe(true);

    expect((await run("open_folder", { path: path.join(root, "nota.txt") })).code).toBe("FOLDER_NOT_FOUND");
    expect((await run("open_folder", { path: path.join(root, "nada") })).code).toBe("FOLDER_NOT_FOUND");
    expect((await run("open_folder", { path: os.homedir() })).code).toBe("PATH_NOT_ALLOWED");
    expect(spawn.calls).toHaveLength(1);
  });
});

describe("toggle_startup", () => {
  /** A registry with the two values EV uses. */
  function fakeRegistry(opts: { readOnly?: boolean; approved?: string } = {}) {
    const values = new Map<string, string>();
    if (opts.approved) values.set("approved", `REG_BINARY    ${opts.approved}`);
    const calls: string[][] = [];
    const run: CommandRunner = async (file, args) => {
      calls.push([file, ...args]);
      const key = args[1]!.includes("StartupApproved") ? "approved" : "run";
      if (args[0] === "query") return values.has(key) ? { exitCode: 0, stdout: values.get(key)! } : { exitCode: 1, stdout: "" };
      if (opts.readOnly) return { exitCode: 1, stdout: "" };
      if (args[0] === "add") values.set(key, args[args.indexOf("/d") + 1]!);
      else values.delete(key);
      return { exitCode: 0, stdout: "" };
    };
    return { run, values, calls };
  }
  const command = "C:\\Mis proyectos\\EV\\Iniciar_EV.bat";
  const startupTools = (registry: ReturnType<typeof fakeRegistry>, exists = true) =>
    setup({ deps: { autostart: createAutostart({ run: registry.run, command, platform: "win32", exists: () => exists }) } });

  it("writes the quoted launcher in the Run key and removes it", async () => {
    const registry = fakeRegistry();
    const { run, state } = startupTools(registry);
    expect((await run("toggle_startup", { enabled: true })).said).toBe("Listo, EV se iniciará con Windows.");
    expect(registry.values.get("run")).toBe(`"${command}"`);
    expect(state.startupEnabled).toBe(true);
    expect(registry.calls.every((c) => c[0] === "reg.exe")).toBe(true);
    expect((await run("toggle_startup", { enabled: false })).code).toBe("OK");
    expect(registry.values.has("run")).toBe(false);
    // Already off: nothing to delete, and still true
    expect((await run("toggle_startup", { enabled: false })).code).toBe("OK");
  });

  it("notices the Task Manager switch", async () => {
    const registry = fakeRegistry({ approved: "030000001234" });
    const autostart = createAutostart({ run: registry.run, command, platform: "win32", exists: () => true });
    registry.values.set("run", `"${command}"`);
    expect(await autostart.isEnabled()).toBe(false);
    await autostart.enable();
    expect(await autostart.isEnabled()).toBe(true);
  });

  it("fails when the launcher is missing or the registry refuses", async () => {
    expect((await startupTools(fakeRegistry(), false).run("toggle_startup", { enabled: true })).code).toBe("STARTUP_NOT_CHANGED");
    expect((await startupTools(fakeRegistry({ readOnly: true })).run("toggle_startup", { enabled: true })).code).toBe("STARTUP_NOT_CHANGED");
  });

  it("the default launcher is the one in the project", () => {
    expect(defaultStartupCommand()).toBe(path.resolve("Iniciar_EV.bat"));
    expect(fs.existsSync(defaultStartupCommand())).toBe(true);
  });
});

describe("system_status", () => {
  function source(): StatusSource {
    let reads = 0;
    return {
      cpus: () => (reads++ === 0 ? [{ times: { user: 0, nice: 0, sys: 0, irq: 0, idle: 0 } }] : [{ times: { user: 20, nice: 0, sys: 5, irq: 0, idle: 75 } }]),
      freemem: () => 4 * 1024 ** 3,
      totalmem: () => 16 * 1024 ** 3,
      uptime: () => 3 * 3600 + 60,
      disk: async () => ({ free: 100 * 1024 ** 3, total: 500 * 1024 ** 3 }),
      wait: async () => {},
    };
  }

  it("reports what the system says", async () => {
    const { run, tools } = setup({ deps: { statusSource: source() } });
    expect(tools["system_status"]!.riskLevel).toBe("READ_ONLY");
    expect((await run("system_status", {})).said).toBe(
      "Batería al 80%. Procesador al 25% y memoria al 75%. Quedan 100 GB libres de 500 en el disco. Encendido hace 3 horas y 1 minuto.",
    );
  });

  it("does not invent what it could not read", async () => {
    const failing = { ...source(), disk: async () => Promise.reject(new Error("no")) };
    const { run } = setup({ ps: { fail: true }, deps: { statusSource: failing } });
    const said = (await run("system_status", {})).said;
    expect(said).toContain("No pude leer la batería.");
    expect(said).not.toContain("disco");
    expect(
      describeSystemStatus({ battery: { present: false }, cpuPercent: 1, memory: { usedPercent: 1, freeGb: 1, totalGb: 1 }, disk: null, uptimeSeconds: 90_000 }),
    ).toContain("Este equipo no tiene batería. Procesador al 1% y memoria al 1%. Encendido hace 1 día y 1 hora.");
  });
});

describe("system tools in general", () => {
  it("offers no script runner and refuses outside Windows", async () => {
    const { tools, run, ps, spawn } = setup({ deps: { platform: "linux" } });
    expect(Object.keys(tools)).toEqual(["launch_application", "set_volume", "control_media", "open_folder", "toggle_startup", "system_status"]);
    for (const [name, input] of [["launch_application", { appName: "code" }], ["set_volume", { level: 1 }], ["control_media", { action: "play" }], ["open_folder", { path: "." }], ["toggle_startup", { enabled: true }]] as const) {
      expect((await run(name, input)).code).toBe("NOT_SUPPORTED");
    }
    expect(ps.calls).toHaveLength(0);
    expect(spawn.calls).toHaveLength(0);
  });

  it("MEDIUM tools ask a clear question", () => {
    const { tools } = setup();
    for (const tool of Object.values(tools)) {
      if (tool.riskLevel === "MEDIUM") expect(tool.confirmation!({ appName: "x", path: "x", enabled: true })).toMatch(/¿.+\?$/);
      expect(tool.describe).toBeDefined();
    }
  });

  it("system tray mock §42", () => {
    const tray = new MockSystemTray();
    expect(tray.getStatus().isListening).toBe(true);
    tray.setListening(false);
    expect(tray.getStatus().isListening).toBe(false);
    tray.setCurrentUser("alex");
    expect(tray.getStatus().currentUser).toBe("alex");
    expect(tray.getMenu().some((m) => m.action === "exit")).toBe(true);
    let seen: string | null = null;
    const off = tray.onAction((a) => (seen = a));
    tray.trigger("exit");
    expect(seen).toBe("exit");
    off();
  });
});
