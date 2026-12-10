import { z } from "zod";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";

export interface SystemState {
  volume: number; // 0..100
  muted: boolean;
  lastApp?: string;
  startupEnabled: boolean;
}

export function createSystemTools(allowlist: Allowlist, state: SystemState): Record<string, EVTool> {
  const launchApp: EVTool<{ appName: string }, { appName: string; launched: boolean }> = {
    name: "launch_application",
    description: "Lanza aplicación allowlist (MEDIUM) — no cmd arbitrario",
    inputSchema: z.object({ appName: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertAppAllowed(input.appName);
      state.lastApp = input.appName;
      // Mock launch — real would use spawn with allowlist; never expose shell
      return { success: true, tool: "launch_application", data: { appName: input.appName, launched: true } };
    },
  };

  const setVolume: EVTool<{ level: number }, { level: number }> = {
    name: "set_volume",
    description: "Ajusta volumen 0..100 (LOW)",
    inputSchema: z.object({ level: z.number().min(0).max(100) }),
    riskLevel: "LOW",
    async execute(input) {
      state.volume = input.level;
      state.muted = input.level === 0;
      return { success: true, tool: "set_volume", data: { level: state.volume } };
    },
  };

  const controlMedia: EVTool<{ action: string }, { action: string }> = {
    name: "control_media",
    description: "Control media play/pause/next/prev (LOW)",
    inputSchema: z.object({ action: z.enum(["play", "pause", "next", "prev", "stop"]) }),
    riskLevel: "LOW",
    async execute(input) {
      return { success: true, tool: "control_media", data: { action: input.action } };
    },
  };

  const openFolder: EVTool<{ path: string }, { path: string }> = {
    name: "open_folder",
    description: "Abre carpeta en explorer (MEDIUM) — solo allowlist",
    inputSchema: z.object({ path: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertPathAllowed(input.path);
      return { success: true, tool: "open_folder", data: { path: input.path } };
    },
  };

  const runScript: EVTool<{ scriptId: string }, { scriptId: string; output: string }> = {
    name: "run_approved_script",
    description: "Ejecuta script aprobado por allowlist (MEDIUM) — nunca arbitrario",
    inputSchema: z.object({ scriptId: z.string().min(1) }),
    riskLevel: "MEDIUM",
    async execute(input) {
      allowlist.assertScriptAllowed(input.scriptId);
      const outputs: Record<string, string> = {
        hello: "Hola desde script hello",
        "list-files": "archivos: a.txt, b.txt",
      };
      return { success: true, tool: "run_approved_script", data: { scriptId: input.scriptId, output: outputs[input.scriptId] ?? `Ejecutado ${input.scriptId}` } };
    },
  };

  const toggleStartup: EVTool<{ enabled: boolean }, { enabled: boolean }> = {
    name: "toggle_startup",
    description: "Activa/desactiva inicio con Windows (MEDIUM)",
    inputSchema: z.object({ enabled: z.boolean() }),
    riskLevel: "MEDIUM",
    async execute(input) {
      state.startupEnabled = input.enabled;
      return { success: true, tool: "toggle_startup", data: { enabled: state.startupEnabled } };
    },
  };

  return {
    launch_application: launchApp,
    set_volume: setVolume,
    control_media: controlMedia,
    open_folder: openFolder,
    run_approved_script: runScript,
    toggle_startup: toggleStartup,
  };
}

export function createDefaultSystemState(): SystemState {
  return { volume: 50, muted: false, startupEnabled: false };
}
