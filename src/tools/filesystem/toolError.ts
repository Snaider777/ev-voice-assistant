/** Structured failures for the file and Git tools: a stable code plus a sentence EV can say aloud (§51). */
import type { Allowlist, PathOperation } from "../../security/allowlist.js";
import type { EVTool, ToolContext, ToolResult } from "../types.js";

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

const NODE_ERRORS: Record<string, [code: string, message: string]> = {
  ENOENT: ["ARCHIVO_NO_EXISTE", "No encontré ese archivo o carpeta."],
  EEXIST: ["ARCHIVO_YA_EXISTE", "Ya existe un archivo con ese nombre."],
  EACCES: ["SIN_ACCESO", "Windows no me deja acceder a ese archivo."],
  EPERM: ["SIN_ACCESO", "Windows no me deja acceder a ese archivo."],
  EBUSY: ["ARCHIVO_EN_USO", "Ese archivo está abierto en otro programa."],
  ENOSPC: ["DISCO_LLENO", "No queda espacio en el disco."],
  EXDEV: ["OTRA_UNIDAD", "No puedo mover archivos entre unidades distintas. Puedo copiarlo."],
};

function toToolError(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  const raw = e instanceof Error ? e.message : String(e);
  const known = NODE_ERRORS[(e as NodeJS.ErrnoException | undefined)?.code ?? ""];
  if (known) return new ToolError(known[0], known[1], raw);
  const coded = /^([A-Z][A-Z_]{3,}): (.+)$/s.exec(raw);
  if (coded) return new ToolError(coded[1]!, coded[2]!);
  return new ToolError("ERROR_INESPERADO", "No pude completar la acción.", raw);
}

/** Builds `execute`: whatever the body throws becomes a structured error, never a false success. */
export function guarded<I, O>(tool: string, run: (input: I, context?: ToolContext) => Promise<O>): EVTool<I, O>["execute"] {
  return async (input, context): Promise<ToolResult<O>> => {
    try {
      if (context?.signal?.aborted) throw new ToolError("CANCELADO", "Cancelé la acción antes de empezar.");
      return { success: true, tool, data: await run(input, context) };
    } catch (e) {
      const { code, message, details } = toToolError(e);
      return { success: false, tool, error: { code, message, ...(details === undefined ? {} : { details }) } };
    }
  };
}

export function assertAllowed(allowlist: Allowlist, target: string, op?: PathOperation): void {
  const check = allowlist.checkPath(target, op);
  if (check.allowed) return;
  const message =
    check.reason === "PROTECTED_PATH"
      ? "Esa ubicación está protegida y no puedo usarla."
      : check.reason === "BLOCKED_PATTERN"
        ? "Ese nombre o ruta no está permitido por seguridad."
        : "Esa ubicación está fuera de las carpetas que puedo usar.";
  throw new ToolError("PATH_NOT_ALLOWED", message, { path: target, reason: check.reason });
}
