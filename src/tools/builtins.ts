import { z } from "zod";
import type { EVTool } from "./types.js";

/** Hora actual en la zona y el idioma configurados (config.timeZone / config.locale). */
export function createGetTimeTool(
  opts: { locale?: string; timeZone?: string } = {},
): EVTool<Record<string, never>, { iso: string; local: string; timeZone: string }> {
  return {
    name: "get_time",
    description: "Obtiene la hora actual del sistema (READ_ONLY)",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    async execute() {
      const now = new Date();
      const locale = opts.locale ?? "es";
      const timeZone = opts.timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      return {
        success: true,
        tool: "get_time",
        data: {
          iso: now.toISOString(),
          local: now.toLocaleString(locale, { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }),
          timeZone,
        },
      };
    },
  };
}

export function createGetUserInfoTool(getActiveUserId: () => string | null): EVTool<Record<string, never>, { activeUserId: string | null }> {
  return {
    name: "get_user_info",
    description: "Obtiene el usuario activo (READ_ONLY)",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    async execute() {
      return {
        success: true,
        tool: "get_user_info",
        data: { activeUserId: getActiveUserId() },
      };
    },
  };
}

export function createEchoTool(): EVTool<{ text: string }, { echo: string }> {
  return {
    name: "echo",
    description: "Devuelve el texto recibido (LOW) — útil para pruebas",
    inputSchema: z.object({ text: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      return { success: true, tool: "echo", data: { echo: input.text } };
    },
  };
}
