import { z } from "zod";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import type { EVTool, ToolContext, ToolResultError } from "../types.js";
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

interface Project {
  name: string;
  fullPath: string;
}

function findCandidateProjects(projectRoots: string[] = []): Project[] {
  const candidates: Project[] = [];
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

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

function clean(name: string): string {
  return name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s_-]+/g, " ").trim();
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** Exact name first, then the only project that contains it. A doubtful match is not opened. */
function findProject(name: string, candidates: Project[]): Project | null {
  const q = clean(name);
  const exact = candidates.find((c) => clean(c.name) === q);
  if (exact) return exact;
  if (q.length < 3) return null;
  const partial = candidates.filter((c) => clean(c.name).includes(q) || (clean(c.name).length >= 3 && ` ${q} `.includes(` ${clean(c.name)} `)));
  return partial.length === 1 ? partial[0]! : null;
}

function closestNames(name: string, candidates: Project[]): string[] {
  const q = clean(name);
  return candidates
    .map((c) => ({ name: c.name, d: clean(c.name).includes(q) ? 0 : editDistance(q, clean(c.name)) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 4)
    .map((c) => c.name);
}

function fail(tool: string, code: string, message: string): ToolResultError {
  return { success: false, tool, error: { code, message } };
}

function projectNotFound(tool: string, name: string, candidates: Project[]): ToolResultError {
  const near = closestNames(name, candidates);
  return fail(tool, "PROJECT_NOT_FOUND", `No encontré un proyecto llamado "${name}".${near.length > 0 ? ` Los más parecidos son: ${near.join(", ")}. ¿Cuál abro?` : ""}`);
}

const NOT_INSTALLED = "No pude abrir Antigravity. Parece que no está instalado en este equipo.";

export interface AntigravityToolOptions {
  brainPath?: string;
  /** Folders to scan for projects (config.antigravity.projectRoots). New projects are created in the first one. */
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

  /** Conversation each user chose to read from. */
  const selected = new Map<string, { id: string; title: string }>();
  const owner = (context?: ToolContext) => context?.userId ?? "";

  const openProject: EVTool<
    { projectPath: string; isNew?: boolean },
    { projectPath: string; projectName: string; launched: boolean; isNew: boolean; alreadyRunning: boolean; speechSummary: string }
  > = {
    name: "open_antigravity_project",
    description: "Abre un proyecto existente o crea uno nuevo en Google Antigravity IDE",
    inputSchema: z.object({
      projectPath: z.string().min(1),
      isNew: z.boolean().optional(),
    }),
    riskLevel: "LOW",
    confirmation: (input) => (input.isNew ? `Voy a crear el proyecto "${path.basename(input.projectPath)}" y abrirlo en Antigravity. ¿Lo hago?` : `Voy a abrir "${path.basename(path.resolve(input.projectPath))}" en Antigravity. ¿Lo abro?`),
    describe: (out) => out.speechSummary,
    async execute(input, context) {
      const tool = "open_antigravity_project";
      const wanted = input.projectPath.trim();
      const isPath = path.isAbsolute(wanted) || wanted === ".";
      let target: string;
      if (isPath) {
        target = path.resolve(wanted);
        if (!allowlist.isPathAllowed(target, "open")) return fail(tool, "PATH_NOT_ALLOWED", "Esa carpeta está protegida o fuera de las carpetas permitidas.");
        if (!fs.existsSync(target) && !input.isNew) return projectNotFound(tool, path.basename(target), findCandidateProjects(projectRoots));
      } else if (input.isNew) {
        // Letters, digits, spaces and a few symbols: a name, never a path
        if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(wanted)) return fail(tool, "INVALID_NAME", `"${wanted}" no sirve como nombre de carpeta.`);
        const root = (projectRoots.length > 0 ? projectRoots : defaultProjectRoots()).find((r) => fs.existsSync(r));
        if (!root) return fail(tool, "NO_PROJECT_ROOT", "No tengo una carpeta de proyectos donde crearlo. Configúrala en antigravity.projectRoots.");
        target = path.join(root, wanted);
        if (fs.existsSync(target)) return fail(tool, "PROJECT_EXISTS", `Ya existe un proyecto llamado "${wanted}". ¿Quieres que lo abra?`);
      } else {
        const candidates = findCandidateProjects(projectRoots);
        const found = findProject(wanted, candidates);
        if (!found) return projectNotFound(tool, wanted, candidates);
        target = found.fullPath;
      }
      if (!allowlist.isPathAllowed(target, input.isNew ? "write" : "open")) return fail(tool, "PATH_NOT_ALLOWED", "Esa carpeta está protegida o fuera de las carpetas permitidas.");

      const res = await controller.openProject(target, { isNewProject: input.isNew, allowlist });
      const projectName = path.basename(target);
      if (!res.launched) return fail(tool, "ANTIGRAVITY_NOT_AVAILABLE", NOT_INSTALLED);
      selected.delete(owner(context));
      const speechSummary = res.isNew
        ? `Listo, creé la carpeta "${projectName}" en ${path.dirname(target)} y la abrí en Antigravity.`
        : `Listo, abrí el proyecto "${projectName}" en Antigravity.`;
      return { success: true, tool, data: { ...res, projectName, speechSummary } };
    },
  };

  const switchProject: EVTool<{ projectName: string }, { success: boolean; projectName: string; projectPath: string; speechSummary: string }> = {
    name: "switch_antigravity_project",
    description: "Abre otro proyecto existente en Google Antigravity buscándolo por su nombre",
    inputSchema: z.object({ projectName: z.string().min(1) }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a abrir el proyecto "${input.projectName}" en Antigravity. ¿Lo abro?`,
    describe: (out) => out.speechSummary,
    async execute(input, context) {
      const tool = "switch_antigravity_project";
      const candidates = findCandidateProjects(projectRoots);
      const found = findProject(input.projectName, candidates);
      if (!found) return projectNotFound(tool, input.projectName, candidates);
      if (!allowlist.isPathAllowed(found.fullPath, "open")) return fail(tool, "PATH_NOT_ALLOWED", "Esa carpeta está protegida o fuera de las carpetas permitidas.");
      const res = await controller.openProject(found.fullPath, { allowlist });
      if (!res.launched) return fail(tool, "ANTIGRAVITY_NOT_AVAILABLE", NOT_INSTALLED);
      selected.delete(owner(context));
      return {
        success: true,
        tool,
        data: { success: true, projectName: found.name, projectPath: found.fullPath, speechSummary: `Listo, abrí el proyecto "${found.name}" en Antigravity.` },
      };
    },
  };

  const switchConversation: EVTool<{ query: string }, { success: boolean; conversationId: string; title: string; speechSummary: string }> = {
    name: "switch_antigravity_conversation",
    description: "Elige de qué conversación de Antigravity leerá EV las respuestas, por tema o por número. No cambia la ventana de Antigravity",
    inputSchema: z.object({ query: z.string().min(1) }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.speechSummary,
    async execute(input, context) {
      const tool = "switch_antigravity_conversation";
      const top = (await reader.searchSessions(input.query, 1))[0];
      if (!top) {
        const recent = (await reader.listSessions(3)).map((r) => `"${oneLine(r.firstUserPrompt, 40)}"`);
        return fail(tool, "CONVERSATION_NOT_FOUND", `No encontré una conversación sobre "${input.query}" en Antigravity.${recent.length > 0 ? ` Las más recientes tratan de: ${recent.join(", ")}.` : ""}`);
      }
      const title = oneLine(top.firstUserPrompt, 70);
      selected.set(owner(context), { id: top.conversationId, title });
      const speechSummary = `Listo, te leeré las respuestas de la conversación sobre "${title}". La ventana de Antigravity no cambia; si quieres seguirla ahí, ábrela tú.`;
      return { success: true, tool, data: { success: true, conversationId: top.conversationId, title, speechSummary } };
    },
  };

  const newConversation: EVTool<Record<string, never>, never> = {
    name: "new_antigravity_conversation",
    description: "NO DISPONIBLE: EV no puede crear conversaciones en Antigravity. Solo sirve para decirlo.",
    inputSchema: z.object({}) as z.ZodType<Record<string, never>>,
    riskLevel: "READ_ONLY",
    async execute() {
      return fail("new_antigravity_conversation", "NOT_SUPPORTED", "No puedo crear conversaciones dentro de Antigravity; créala tú en su ventana. Después sí puedo leerte lo que responda.");
    },
  };

  const listProjects: EVTool<Record<string, never>, { projects: Array<{ name: string; fullPath: string }>; summary: string }> = {
    name: "list_antigravity_projects",
    description: "Lista los proyectos disponibles en el equipo que pueden abrirse en Antigravity",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    describe: (out) => out.summary,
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
    description: "Lista las sesiones recientes y tareas activas en Antigravity",
    inputSchema: z.object({ limit: z.number().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.summary,
    async execute(input) {
      const sessions = await reader.listSessions(input.limit ?? 5);
      if (sessions.length === 0) {
        return { success: true, tool: "list_antigravity_sessions", data: { sessions, summary: "No encontré conversaciones guardadas de Antigravity." } };
      }
      const top3 = sessions.slice(0, 3);
      const listDesc = top3
        .map((s, idx) => `${idx + 1}: "${oneLine(s.firstUserPrompt, 50)}"`)
        .join(". ");
      const summary = `Tus últimas conversaciones en Antigravity son: ${listDesc}. ¿De cuál quieres que te lea la respuesta?`;
      return { success: true, tool: "list_antigravity_sessions", data: { sessions, summary } };
    },
  };

  const readResponse: EVTool<
    { conversationId?: string },
    { conversationId: string; lastResponse: string; summaryForVoice: string }
  > = {
    name: "read_antigravity_response",
    description: "Lee la última respuesta generada por el agente de Antigravity para narrarla por voz",
    inputSchema: z.object({ conversationId: z.string().optional() }),
    riskLevel: "READ_ONLY",
    describe: (out) => out.summaryForVoice,
    async execute(input, context) {
      const tool = "read_antigravity_response";
      const choice = selected.get(owner(context));
      try {
        const res = await reader.getLatestAssistantResponse(input.conversationId ?? choice?.id);
        return { success: true, tool, data: res };
      } catch (e) {
        const code = /^([A-Z_]+):/.exec((e as Error).message)?.[1] ?? "ANTIGRAVITY_READ_FAILED";
        const messages: Record<string, string> = {
          NO_SESSIONS_FOUND: "No encontré conversaciones guardadas de Antigravity.",
          TRANSCRIPT_NOT_FOUND: "No encontré esa conversación de Antigravity.",
          NO_RESPONSE_IN_SESSION: "Esa conversación de Antigravity todavía no tiene una respuesta.",
        };
        return fail(tool, code, messages[code] ?? "No pude leer la conversación de Antigravity.");
      }
    },
  };

  return {
    open_antigravity_project: openProject,
    switch_antigravity_project: switchProject,
    switch_antigravity_conversation: switchConversation,
    new_antigravity_conversation: newConversation,
    list_antigravity_projects: listProjects,
    list_antigravity_sessions: listSessions,
    read_antigravity_response: readResponse,
  };
}
