import { z } from "zod";
import type { EVTool, ToolContext, ToolResultError } from "../types.js";
import { normalizeString } from "../filesystem/fuzzy.js";
import { ReminderStore, type Reminder } from "./reminders.js";
import { NoteStore, type Note } from "./notes.js";
import { describeWhen, extractWhen, withoutRepetition } from "./when.js";

export { ReminderStore, ReminderScheduler, type Reminder, type Clock, type ReminderSchedulerOptions } from "./reminders.js";
export { NoteStore, type Note } from "./notes.js";
export { describeWhen, extractWhen, parseReminderRequest } from "./when.js";

export interface ProductivityDeps {
  reminders: ReminderStore;
  notes: NoteStore;
  timeZone?: string | undefined;
  now?: () => number;
}

/** What EV says when a reminder is due. One that waited (EV closed, other user active) says when it was for. */
export function reminderAnnouncement(reminder: Reminder, opts: { now?: number; timeZone?: string | undefined } = {}): string {
  const now = opts.now ?? Date.now();
  const due = new Date(reminder.dueAt);
  if (now - due.getTime() < 2 * 60_000) return `Te recuerdo: ${reminder.text}.`;
  const when = due.toLocaleString("es", {
    ...(opts.timeZone?.trim() ? { timeZone: opts.timeZone.trim() } : {}),
    weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit",
  });
  return `Tenías un recordatorio del ${when}: ${reminder.text}.`;
}

const Text = z.string().trim().min(1).max(500);
const Target = z
  .object({
    text: z.string().trim().min(1).optional().describe("Palabras que aparecen en el texto"),
    id: z.string().min(1).optional().describe("Identificador devuelto al listar"),
  })
  .refine((v) => v.text !== undefined || v.id !== undefined, "Falta text o id");
type TargetInput = z.infer<typeof Target>;

export function createProductivityTools(deps: ProductivityDeps): Record<string, EVTool> {
  const { reminders, notes } = deps;
  const now = (): Date => new Date((deps.now ?? Date.now)());
  const sayWhen = (r: Reminder): string => describeWhen(new Date(r.dueAt), { now: now(), timeZone: deps.timeZone });

  const createReminder: EVTool<{ text: string; when: string }, Reminder> = {
    name: "create_reminder",
    description: "Crea un recordatorio para el usuario actual que se avisa una sola vez a la hora indicada. No puede repetirse",
    inputSchema: z.object({
      text: Text.describe("Qué hay que recordar, sin la hora"),
      when: z.string().trim().min(1).max(200).describe('Cuándo: "en 10 minutos", "mañana a las 9", "el lunes a las 5 de la tarde" o una fecha ISO local'),
    }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a crear el recordatorio "${input.text}" para ${input.when}. ¿Lo creo?`,
    // The model may leave "todos los días" in the text
    describe: (output) => `Listo, te lo recuerdo ${sayWhen(output)}: ${output.text}.${withoutRepetition(output.text) === null ? "" : " Solo puedo avisarte esa vez."}`,
    execute: (input, context) =>
      forUser(createReminder.name, context, (userId) => {
        if (withoutRepetition(input.when) !== null) return fail(createReminder.name, "NOT_SUPPORTED", "Solo puedo avisarte una vez, así que no creé el recordatorio. Dime para qué día y hora lo quieres.");
        const when = extractWhen(input.when, { now: now(), timeZone: deps.timeZone });
        if (!when) return fail(createReminder.name, "INVALID_TIME", "No entendí para cuándo es, o esa hora ya pasó. Dime, por ejemplo, mañana a las 9.");
        return ok(createReminder.name, reminders.add(userId, input.text, when.at));
      }),
  };

  const listReminders: EVTool<Record<string, never>, { reminders: Reminder[] }> = {
    name: "list_reminders",
    description: "Lista los recordatorios pendientes del usuario actual",
    inputSchema: z.object({}),
    riskLevel: "READ_ONLY",
    describe: ({ reminders: items }) => {
      if (items.length === 0) return "No tienes recordatorios pendientes.";
      return `Tienes ${items.length === 1 ? "un recordatorio" : `${items.length} recordatorios`}: ${items.map((r) => `${r.text}, ${sayWhen(r)}`).join("; ")}.`;
    },
    execute: (_input, context) =>
      forUser(listReminders.name, context, (userId) => ok(listReminders.name, { reminders: reminders.list(userId) })),
  };

  const deleteReminder: EVTool<TargetInput, Reminder> = {
    name: "delete_reminder",
    description: "Borra un recordatorio pendiente del usuario actual, por palabras de su texto o por id",
    inputSchema: Target,
    riskLevel: "MEDIUM",
    confirmation: (input) => `Voy a borrar ${input.text ? `el recordatorio "${input.text}"` : "ese recordatorio"}. ¿Lo borro?`,
    describe: (output) => `Borré el recordatorio: ${output.text}.`,
    execute: (input, context) =>
      forUser(deleteReminder.name, context, (userId) => {
        const found = findOne(deleteReminder.name, reminders.list(userId), input, "recordatorio");
        if ("error" in found) return found;
        reminders.remove(userId, found.item.id);
        return ok(deleteReminder.name, found.item);
      }),
  };

  const createNote: EVTool<{ text: string; shared?: boolean | undefined }, Note> = {
    name: "create_note",
    description: "Guarda una nota del usuario actual; shared solo si pide compartirla con los demás",
    inputSchema: z.object({
      text: z.string().trim().min(1).max(4000),
      shared: z.boolean().optional().describe("true solo si el usuario pide que la vean todos"),
    }),
    riskLevel: "LOW",
    confirmation: (input) => `Voy a guardar ${input.shared ? "para todos " : ""}la nota "${shorten(input.text)}". ¿La guardo?`,
    describe: (output) => (output.shared ? "Listo, guardé la nota para todos." : "Listo, guardé la nota."),
    execute: (input, context) =>
      forUser(createNote.name, context, (userId) => ok(createNote.name, notes.add(userId, input.text, input.shared === true))),
  };

  const listNotes: EVTool<{ query?: string | undefined }, { notes: Note[] }> = {
    name: "list_notes",
    description: "Lista las notas del usuario actual y las compartidas; query filtra por palabras",
    inputSchema: z.object({ query: z.string().trim().optional() }),
    riskLevel: "READ_ONLY",
    describe: ({ notes: items }, input) => {
      if (items.length === 0) return input.query ? `No encontré notas sobre "${input.query}".` : "No tienes notas guardadas.";
      const shown = items.slice(0, 5).map((n) => `${shorten(n.text)}${n.shared ? " (compartida)" : ""}`).join("; ");
      return `${items.length === 1 ? "Hay una nota" : `Hay ${items.length} notas`}: ${shown}.${items.length > 5 ? " Te leí las cinco más recientes." : ""}`;
    },
    execute: (input, context) =>
      forUser(listNotes.name, context, (userId) =>
        ok(listNotes.name, { notes: notes.list(userId).filter((n) => !input.query || containsWords(n.text, input.query)) }),
      ),
  };

  const deleteNote: EVTool<TargetInput, Note> = {
    name: "delete_note",
    description: "Borra una nota del usuario actual o compartida, por palabras de su texto o por id",
    inputSchema: Target,
    riskLevel: "MEDIUM",
    confirmation: (input) => `Voy a borrar ${input.text ? `la nota "${shorten(input.text)}"` : "esa nota"}. ¿La borro?`,
    describe: (output) => `Borré la nota${output.shared ? " compartida" : ""}: ${shorten(output.text)}.`,
    execute: (input, context) =>
      forUser(deleteNote.name, context, (userId) => {
        const found = findOne(deleteNote.name, notes.list(userId), input, "nota");
        if ("error" in found) return found;
        notes.remove(userId, found.item.id);
        return ok(deleteNote.name, found.item);
      }),
  };

  return Object.fromEntries(
    [createReminder, listReminders, deleteReminder, createNote, listNotes, deleteNote].map((t) => [t.name, t as unknown as EVTool]),
  );
}

const ok = <T>(tool: string, data: T): { success: true; tool: string; data: T } => ({ success: true, tool, data });

const fail = (tool: string, code: string, message: string, details?: unknown): ToolResultError => ({
  success: false,
  tool,
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/** Runs with the user who asked (§37). A disk problem becomes an answer, never a false "guardado". */
async function forUser<R>(tool: string, context: ToolContext | undefined, action: (userId: string) => R): Promise<R | ToolResultError> {
  if (!context?.userId) return fail(tool, "NO_ACTIVE_USER", "Primero dime quién eres.");
  try {
    return action(context.userId);
  } catch {
    return fail(tool, "STORAGE_ERROR", "No pude leer o guardar los datos en el disco.");
  }
}

function containsWords(text: string, words: string): boolean {
  const haystack = normalizeString(text);
  return normalizeString(words).split(/\s+/).every((w) => haystack.includes(w));
}

/** Exactly one match, or an error: deleting never guesses. */
function findOne<T extends { id: string; text: string }>(
  tool: string,
  items: readonly T[],
  target: TargetInput,
  noun: "recordatorio" | "nota",
): { item: T } | ToolResultError {
  let matches = target.id !== undefined ? items.filter((i) => i.id === target.id) : items.filter((i) => containsWords(i.text, target.text!));
  if (matches.length > 1 && target.text !== undefined) {
    const exact = matches.filter((i) => normalizeString(i.text) === normalizeString(target.text!));
    if (exact.length === 1) matches = exact;
  }
  if (matches.length === 0) return fail(tool, "NOT_FOUND", noun === "nota" ? "No encontré esa nota." : "No encontré ese recordatorio.");
  if (matches.length > 1) {
    const options = matches.slice(0, 4).map((i) => shorten(i.text));
    return fail(tool, "AMBIGUOUS", `Hay ${matches.length} que coinciden: ${options.join("; ")}. ¿Cuál borro?`, { options });
  }
  return { item: matches[0]! };
}

function shorten(text: string, max = 80): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
