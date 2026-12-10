import { z } from "zod";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import type { EVTool } from "../types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { AntigravityController } from "./controller.js";
import type { SpawnFn } from "../system/launch.js";
import { AntigravityTranscriptReader, type AntigravitySessionSummary } from "./transcriptReader.js";

/** Default project folders: the user's Desktop, Documents and a few common code folders, plus EV's neighbours. */
export function defaultProjectRoots(home = os.homedir()): string[] {
  return [
    path.join(home, "Desktop"),
    path.join(home, "OneDrive", "Desktop"),
    path.join(home, "OneDrive", "Escritorio"),
    path.join(home, "Documents"),
    path.join(home, "dev"),
    path.join(home, "source", "repos"),
  ];
}

function findCandidateProjects(projectRoots: string[] = []): Array<{ name: string; fullPath: string }> {
  const candidates: Array<{ name: string; fullPath: string }> = [];
  const roots = [
    path.resolve("."),
    path.resolve(".."),
    path.resolve("../.."),
    ...(projectRoots.length > 0 ? projectRoots : defaultProjectRoots()),
  ];

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      const items = fs.readdirSync(root, { withFileTypes: true });
      for (const item of items) {
        if (item.isDirectory() && !item.name.startsWith(".") && item.name !== "node_modules" && item.name !== "dist") {
          const fullPath = path.join(root, item.name);
          if (!candidates.some((c) => c.fullPath.toLowerCase() === fullPath.toLowerCase())) {
            candidates.push({ name: item.name, fullPath });
          }
        }
      }
    } catch {}
  }
  return candidates;
}

export interface AntigravityToolOptions {
  brainPath?: string;
  /** Folders to scan for projects (config.antigravity.projectRoots). */
  projectRoots?: string[];
  /** Injected in tests so no real Antigravity window opens. */
  spawnImpl?: SpawnFn;
}

export function createAntigravityTools(allowlist: Allowlist, options: string | AntigravityToolOptions = {}): Record<string, EVTool> {
  const opts: AntigravityToolOptions = typeof options === "string" ? { brainPath: options } : options;
  const brainPath = opts.brainPath;
  const projectRoots = (opts.projectRoots ?? []).map((r) => path.resolve(r.replace(/^~(?=$|[\\/])/, os.homedir())));
  const controller = new AntigravityController(undefined, opts.spawnImpl);
  const reader = new AntigravityTranscriptReader(brainPath);

  const openProject: EVTool<
    { projectPath: string; isNew?: boolean },
    { projectPath: string; projectName: string; launched: boolean; isNew: boolean; alreadyRunning: boolean; speechSummary: string }
  > = {
    name: "open_antigravity_project",
    description: "Abre un proyecto existente o crea uno nuevo en Google Antigravity IDE (LOW)",
    inputSchema: z.object({
      projectPath: z.string().min(1),
      isNew: z.boolean().optional(),
    }),
    riskLevel: "LOW",
    async execute(input) {
      let resolved = path.resolve(input.projectPath);
      // Si la ruta indicada no existe directamente, buscar en proyectos de usuario
      if (!fs.existsSync(resolved)) {
        const candidates = findCandidateProjects(projectRoots);
        const cleanName = path.basename(input.projectPath).toLowerCase();
        const found = candidates.find((c) => c.name.toLowerCase() === cleanName || c.name.toLowerCase().includes(cleanName));
        if (found) {
          resolved = found.fullPath;
        }
      }

      allowlist.assertPathAllowed(resolved);
      const res = await controller.openProject(resolved, {
        isNewProject: input.isNew,
        allowlist,
      });

      const projectName = path.basename(resolved);
      if (!res.launched) {
        return {
          success: false,
          tool: "open_antigravity_project",
          error: { code: "ANTIGRAVITY_NOT_AVAILABLE", message: "No pude abrir Antigravity. Parece que no está instalado en este equipo." },
        };
      }
      const speechSummary = res.alreadyRunning
        ? `Antigravity ya está abierto en el proyecto "${projectName}". ¿Deseas abrir una conversación existente o crear una nueva?`
        : `Listo, abrí el proyecto "${projectName}" en Antigravity. ¿Deseas abrir una conversación existente o crear una nueva?`;

      return {
        success: true,
        tool: "open_antigravity_project",
        data: {
          ...res,
          projectName,
          speechSummary,
        },
      };
    },
  };

  const switchProject: EVTool<
    { projectName: string },
    { success: boolean; projectName: string; projectPath?: string; speechSummary: string }
  > = {
    name: "switch_antigravity_project",
    description: "Cambia o abre un proyecto específico en Google Antigravity buscando por coincidencia de nombre (LOW)",
    inputSchema: z.object({ projectName: z.string().min(1) }),
    riskLevel: "LOW",
    async execute(input) {
      const candidates = findCandidateProjects(projectRoots);
      const q = input.projectName.toLowerCase().trim();

      const exact = candidates.find((c) => c.name.toLowerCase() === q);
      const partial = exact || candidates.find((c) => c.name.toLowerCase().includes(q) || q.includes(c.name.toLowerCase()));

      if (partial) {
        allowlist.assertPathAllowed(partial.fullPath);
        await controller.openProject(partial.fullPath, { allowlist });
        const speechSummary = `Listo, cambié al proyecto "${partial.name}" en Antigravity. ¿Deseas abrir una conversación existente o crear una nueva?`;
        return {
          success: true,
          tool: "switch_antigravity_project",
          data: { success: true, projectName: partial.name, projectPath: partial.fullPath, speechSummary },
        };
      }

      const availableNames = candidates.slice(0, 5).map((c) => c.name).join(", ");
      const speechSummary = `No encontré ningún proyecto llamado "${input.projectName}". Tengo disponibles: ${availableNames}. ¿Cuál de ellos deseas abrir?`;
      return {
        success: true,
        tool: "switch_antigravity_project",
        data: { success: false, projectName: input.projectName, speechSummary },
      };
    },
  };

  const switchConversation: EVTool<
    { query: string },
    { success: boolean; conversationId?: string; title?: string; speechSummary: string }
  > = {
    name: "switch_antigravity_conversation",
    description: "Selecciona una conversación previa en Antigravity según el tema o palabras clave (READ_ONLY)",
    inputSchema: z.object({ query: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const matches = await reader.searchSessions(input.query, 3);
      if (matches.length > 0 && matches[0]) {
        const top = matches[0];
        const cleanTitle = top.firstUserPrompt.slice(0, 70);
        const speechSummary = `Listo, seleccioné la conversación sobre "${cleanTitle}". Puedes dictarme lo que quieres agregar o preguntarme qué respondió.`;
        return {
          success: true,
          tool: "switch_antigravity_conversation",
          data: { success: true, conversationId: top.conversationId, title: cleanTitle, speechSummary },
        };
      }

      const recent = await reader.listSessions(3);
      const recentList = recent.map((r) => `"${r.firstUserPrompt.slice(0, 40)}"`).join(", ");
      const speechSummary = recent.length > 0
        ? `No encontré una conversación sobre "${input.query}". Las más recientes tratan de: ${recentList}. ¿Deseas abrir alguna de ellas o crear una nueva?`
        : `No encontré conversaciones sobre "${input.query}". ¿Deseas crear una nueva?`;

      return {
        success: true,
        tool: "switch_antigravity_conversation",
        data: { success: false, speechSummary },
      };
    },
  };

  const listProjects: EVTool<Record<string, never>, { projects: Array<{ name: string; fullPath: string }>; summary: string }> = {
    name: "list_antigravity_projects",
    description: "Lista los proyectos disponibles en el equipo que pueden abrirse en Antigravity (READ_ONLY)",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    async execute() {
      const candidates = findCandidateProjects(projectRoots);
      const names = candidates.slice(0, 5).map((c) => c.name);
      const summary = names.length > 0
        ? `Tienes los siguientes proyectos disponibles: ${names.join(", ")}. ¿Cuál de ellos deseas abrir en Antigravity?`
        : "No encontré proyectos en tus carpetas habituales.";
      return { success: true, tool: "list_antigravity_projects", data: { projects: candidates, summary } };
    },
  };

  const listSessions: EVTool<{ limit?: number }, { sessions: AntigravitySessionSummary[]; summary: string }> = {
    name: "list_antigravity_sessions",
    description: "Lista las sesiones recientes y tareas activas en Antigravity (READ_ONLY)",
    inputSchema: z.object({ limit: z.number().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const sessions = await reader.listSessions(input.limit ?? 5);
      if (sessions.length === 0) {
        return { success: true, tool: "list_antigravity_sessions", data: { sessions, summary: "No se encontraron sesiones registradas en Antigravity. ¿Deseas crear una nueva?" } };
      }
      const top3 = sessions.slice(0, 3);
      const listDesc = top3
        .map((s, idx) => `${idx + 1}: "${s.firstUserPrompt.slice(0, 50).replace(/\r?\n/g, ' ')}"`)
        .join(". ");
      const summary = `Tienes ${sessions.length} sesión(es) en Antigravity. Las últimas son: ${listDesc}. ¿A cuál de ellas deseas ir o prefieres crear una nueva?`;
      return { success: true, tool: "list_antigravity_sessions", data: { sessions, summary } };
    },
  };

  const readResponse: EVTool<
    { conversationId?: string },
    { conversationId: string; lastResponse: string; summaryForVoice: string }
  > = {
    name: "read_antigravity_response",
    description: "Lee la última respuesta generada por el agente de Antigravity para narrarla por voz (READ_ONLY)",
    inputSchema: z.object({ conversationId: z.string().optional() }),
    riskLevel: "READ_ONLY",
    async execute(input) {
      const res = await reader.getLatestAssistantResponse(input.conversationId);
      return { success: true, tool: "read_antigravity_response", data: res };
    },
  };

  return {
    open_antigravity_project: openProject,
    switch_antigravity_project: switchProject,
    switch_antigravity_conversation: switchConversation,
    list_antigravity_projects: listProjects,
    list_antigravity_sessions: listSessions,
    read_antigravity_response: readResponse,
  };
}
