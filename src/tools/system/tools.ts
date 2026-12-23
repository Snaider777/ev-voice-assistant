import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { EVTool, ToolResultError } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { spawnPowerShellRunner, type PowerShellRunner } from "../filesystem/windowsIndex.js";
import { assertSafeShellTarget, buildExplorerArgs } from "../filesystem/opener.js";
import { launchDetached, type SpawnFn } from "./launch.js";
import { AppCatalog, cleanName, isDeniedApp } from "./apps.js";
import { MEDIA_ACTIONS, runMedia, runVolume, type MediaAction, type MediaResult, type VolumeOperation, type VolumeState } from "./audio.js";
import { createAutostart, type Autostart } from "./autostart.js";
import { describeSystemStatus, readSystemStatus, type StatusSource, type SystemStatus } from "./status.js";

/** Last values confirmed by Windows. null = not read yet. */
export interface SystemState {
  volume: number | null; // 0..100
  muted: boolean;
  lastApp?: string;
  startupEnabled: boolean | null;
}

export interface SystemToolsDeps {
  /** Runs the constant PowerShell scripts. */
  runPowerShell?: PowerShellRunner;
  /** Starts programs without a shell. */
  spawn?: SpawnFn;
  autostart?: Autostart;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
  statusSource?: StatusSource;
}

export interface SetVolumeInput {
  level?: number | undefined;
  delta?: number | undefined;
  mute?: boolean | undefined;
}

const DONE_MEDIA: Record<MediaAction, string> = {
  play: "Listo, sigue la reproducción.",
  pause: "Listo, lo pausé.",
  toggle: "Listo.",
  next: "Pasé a la siguiente.",
  prev: "Volví a la anterior.",
  stop: "Detuve la reproducción.",
};

export function createSystemTools(allowlist: Allowlist, state: SystemState, deps: SystemToolsDeps = {}): Record<string, EVTool> {
  const platform = deps.platform ?? process.platform;
  const run = deps.runPowerShell ?? spawnPowerShellRunner;
  const autostart = deps.autostart ?? createAutostart({ platform });
  const catalog = new AppCatalog({ run, ...(deps.env ? { env: deps.env } : {}), ...(deps.exists ? { exists: deps.exists } : {}) });

  const fail = (tool: string, code: string, message: string, details?: unknown): ToolResultError => ({
    success: false,
    tool,
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
  const onlyWindows = (tool: string): ToolResultError | null =>
    platform === "win32" ? null : fail(tool, "NOT_SUPPORTED", "Eso solo lo puedo hacer en Windows.");

  const launchApp: EVTool<{ appName: string }, { appName: string; launched: true }> = {
    name: "launch_application",
    description: "Abre una aplicación instalada en Windows por su nombre, sin rutas ni argumentos",
    inputSchema: z.object({ appName: z.string().trim().min(1).max(80).describe("Nombre de la aplicación, por ejemplo Spotify o Calculadora") }),
    riskLevel: "MEDIUM",
    confirmation: (input) => `Voy a abrir ${catalog.peekName(input.appName) ?? input.appName}. ¿Lo abro?`,
    describe: (output) => `Abriendo ${output.appName}.`,
    async execute(input) {
      const tool = launchApp.name;
      const unsupported = onlyWindows(tool);
      if (unsupported) return unsupported;
      if (/[\\/:"<>|*?%$&;`]/.test(input.appName) || !cleanName(input.appName)) {
        return fail(tool, "INVALID_APP_NAME", "Solo abro aplicaciones por su nombre, no por ruta ni con argumentos.");
      }
      if (isDeniedApp({ name: input.appName, exePath: `${input.appName.trim()}.exe` })) {
        return fail(tool, "APP_NOT_ALLOWED", "No abro consolas ni herramientas del sistema.");
      }
      const match = await catalog.find(input.appName);
      if (match.kind === "none") return fail(tool, "APP_NOT_FOUND", `No encontré "${input.appName}" entre las aplicaciones instaladas.`);
      if (match.kind === "ambiguous") {
        return fail(tool, "APP_AMBIGUOUS", `Encontré varias: ${match.names.join(", ")}. ¿Cuál abro?`, { options: match.names });
      }
      const { app } = match;
      const started = app.appId
        ? await launchDetached("explorer.exe", [`"shell:AppsFolder\\${app.appId}"`], deps.spawn, { verbatim: true })
        : await launchDetached(app.exePath!, [], deps.spawn);
      if (!started) return fail(tool, "APP_NOT_AVAILABLE", `Windows no pudo abrir ${app.name}.`);
      state.lastApp = app.name;
      return { success: true, tool, data: { appName: app.name, launched: true } };
    },
  };

  const setVolume: EVTool<SetVolumeInput, VolumeState> = {
    name: "set_volume",
    description: "Cambia el volumen general de Windows: nivel exacto (level), subir o bajar (delta), o silenciar (mute)",
    inputSchema: z
      .object({
        level: z.number().min(0).max(100).optional().describe("Nivel final de 0 a 100. Si está, delta no cuenta"),
        delta: z.number().min(-100).max(100).optional().describe("Cuánto subir (positivo) o bajar (negativo)"),
        mute: z.boolean().optional().describe("true silencia, false quita el silencio"),
      })
      .refine((v) => v.level !== undefined || v.delta !== undefined || v.mute !== undefined, "Falta level, delta o mute"),
    riskLevel: "LOW",
    confirmation: (input) => {
      if (input.mute) return "Voy a silenciar el equipo. ¿Lo hago?";
      if (input.level !== undefined) return `Voy a poner el volumen al ${Math.round(input.level)}%. ¿Lo hago?`;
      if (input.delta !== undefined) return `Voy a ${input.delta < 0 ? "bajar" : "subir"} el volumen ${Math.abs(Math.round(input.delta))} puntos. ¿Lo hago?`;
      return "Voy a quitar el silencio. ¿Lo hago?";
    },
    describe: (output) => (output.muted ? "Listo, silencié el equipo." : `Listo, el volumen quedó al ${output.level}%.`),
    async execute(input) {
      const tool = setVolume.name;
      const unsupported = onlyWindows(tool);
      if (unsupported) return unsupported;
      const operation: VolumeOperation = input.mute
        ? { op: "mute" }
        : input.level !== undefined
          ? { op: "set", value: input.level }
          : input.delta !== undefined
            ? { op: "delta", value: input.delta }
            : { op: "unmute" };
      const after = await runVolume(run, operation);
      if (!after) return fail(tool, "VOLUME_UNAVAILABLE", "No pude cambiar el volumen de Windows.");
      state.volume = after.level;
      state.muted = after.muted;
      // Windows answered, but did it obey? Rounding and driver steps can move it a little
      const obeyed =
        operation.op === "mute" ? after.muted
        : operation.op === "unmute" ? !after.muted
        : operation.op === "set" ? Math.abs(after.level - operation.value) <= 2
        : true;
      if (!obeyed) return fail(tool, "VOLUME_NOT_CHANGED", `Windows no aplicó el cambio; el volumen sigue al ${after.level}%.`);
      return { success: true, tool, data: after };
    },
  };

  const controlMedia: EVTool<{ action: MediaAction }, MediaResult & { action: MediaAction }> = {
    name: "control_media",
    description: "Controla lo que está sonando en Windows: play, pause, toggle, next, prev o stop",
    inputSchema: z.object({ action: z.enum(MEDIA_ACTIONS) }),
    riskLevel: "LOW",
    describe: (output) => {
      if (output.method === "key") return "Pulsé la tecla multimedia, pero no puedo saber si el reproductor respondió.";
      if (output.action === "pause" && output.wasPlaying === false) return "Ya estaba en pausa.";
      if (output.action === "play" && output.wasPlaying === true) return "Ya se estaba reproduciendo.";
      return DONE_MEDIA[output.action];
    },
    async execute(input) {
      const tool = controlMedia.name;
      const unsupported = onlyWindows(tool);
      if (unsupported) return unsupported;
      const result = await runMedia(run, input.action);
      if (!result) return fail(tool, "MEDIA_UNAVAILABLE", "No pude controlar la reproducción.");
      if (result.method === "session" && !result.session) return fail(tool, "NO_MEDIA_SESSION", "No hay nada reproduciéndose que pueda controlar.");
      if (result.method === "session" && !result.accepted) return fail(tool, "MEDIA_REJECTED", "El reproductor no aceptó esa orden.");
      return { success: true, tool, data: { ...result, action: input.action } };
    },
  };

  const openFolder: EVTool<{ path: string }, { path: string }> = {
    name: "open_folder",
    description: "Abre en el Explorador una carpeta permitida, dada por su ruta completa",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "MEDIUM",
    confirmation: (input) => `Voy a abrir la carpeta ${input.path}. ¿La abro?`,
    describe: (output) => `Abrí la carpeta ${path.basename(output.path) || output.path}.`,
    async execute(input) {
      const tool = openFolder.name;
      const unsupported = onlyWindows(tool);
      if (unsupported) return unsupported;
      if (!allowlist.isPathAllowed(input.path, "open")) return fail(tool, "PATH_NOT_ALLOWED", "Esa carpeta está fuera de las que puedo abrir.");
      const target = path.resolve(input.path);
      const isFolder = await fs.promises.stat(target).then((s) => s.isDirectory(), () => false);
      if (!isFolder) return fail(tool, "FOLDER_NOT_FOUND", "No encontré esa carpeta.");
      assertSafeShellTarget(target);
      const opened = await launchDetached("explorer.exe", buildExplorerArgs(target, "open"), deps.spawn, { verbatim: true });
      if (!opened) return fail(tool, "EXPLORER_NOT_AVAILABLE", "No pude abrir el Explorador de archivos.");
      return { success: true, tool, data: { path: target } };
    },
  };

  const toggleStartup: EVTool<{ enabled: boolean }, { enabled: boolean }> = {
    name: "toggle_startup",
    description: "Activa o desactiva que EV se inicie con Windows",
    inputSchema: z.object({ enabled: z.boolean() }),
    riskLevel: "MEDIUM",
    confirmation: (input) =>
      input.enabled ? "Voy a hacer que EV se inicie con Windows. ¿Lo activo?" : "EV dejará de iniciarse con Windows. ¿Lo desactivo?",
    describe: (output) => (output.enabled ? "Listo, EV se iniciará con Windows." : "Listo, EV ya no se iniciará con Windows."),
    async execute(input) {
      const tool = toggleStartup.name;
      const unsupported = onlyWindows(tool);
      if (unsupported) return unsupported;
      try {
        await (input.enabled ? autostart.enable() : autostart.disable());
        state.startupEnabled = await autostart.isEnabled();
      } catch (e) {
        return fail(tool, "STARTUP_NOT_CHANGED", e instanceof Error ? e.message : "No pude cambiar el inicio automático.");
      }
      if (state.startupEnabled !== input.enabled) return fail(tool, "STARTUP_NOT_CHANGED", "Windows no aplicó el cambio del inicio automático.");
      return { success: true, tool, data: { enabled: input.enabled } };
    },
  };

  const systemStatus: EVTool<Record<string, never>, SystemStatus> = {
    name: "system_status",
    description: "Estado del equipo: batería, procesador, memoria, disco y tiempo encendido",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    describe: (output) => describeSystemStatus(output),
    async execute() {
      return { success: true, tool: systemStatus.name, data: await readSystemStatus(platform === "win32" ? run : null, deps.statusSource) };
    },
  };

  return Object.fromEntries(
    [launchApp, setVolume, controlMedia, openFolder, toggleStartup, systemStatus].map((t) => [t.name, t as unknown as EVTool]),
  );
}

export function createDefaultSystemState(): SystemState {
  return { volume: null, muted: false, startupEnabled: null };
}
