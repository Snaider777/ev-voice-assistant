import type { ToolResultError } from "../types.js";

/** Error with a code for the program and a sentence for the user (§51). */
export class BrowserError extends Error {
  constructor(
    readonly code: string,
    readonly userMessage: string,
  ) {
    super(`${code}: ${userMessage}`);
    this.name = "BrowserError";
  }
}

const KNOWN: Record<string, string> = {
  BRAVE_NOT_IN_EV_MODE: "Brave está abierto sin el modo de control de EV. Di «reinicia Brave» y lo reabro con tus pestañas, o ciérralo y vuelve a pedírmelo.",
  BRAVE_NOT_INSTALLED: "No encontré Brave instalado en este equipo.",
  PLAYWRIGHT_NOT_INSTALLED: "Falta el componente de automatización del navegador (Playwright). Ejecuta npm install.",
  SPOTIFY_NOT_LOGGED_IN: "Spotify no tiene la sesión iniciada en Brave. Inicia sesión una vez en open.spotify.com y vuelve a pedírmelo.",
  SPOTIFY_UI_CHANGED: "La página de Spotify cambió y no encontré el botón de reproducir.",
  UI_CALIBRATION_REQUIRED: "La interfaz de la página cambió y no encontré lo que necesitaba usar.",
  NO_ACTIVE_USER: "¿Quién eres? Di «soy» y tu nombre.",
  PATH_NOT_ALLOWED: "Ese archivo está en una ubicación protegida o fuera de las carpetas permitidas.",
  BROWSER_NOT_AVAILABLE: "El navegador no está disponible.",
};

function codeOf(e: unknown): string | null {
  if (e instanceof BrowserError) return e.code;
  const msg = e instanceof Error ? e.message : String(e);
  return /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+):/.exec(msg)?.[1] ?? null;
}

/** Natural sentence for a browser error, or null if it is not a known one. */
export function friendlyBrowserMessage(e: unknown): string | null {
  if (e instanceof BrowserError) return e.userMessage;
  const code = codeOf(e);
  return (code && KNOWN[code]) ?? null;
}

/** Turns any failure into a truthful tool result. The technical text only goes in `details`. */
export function browserToolError(tool: string, e: unknown): ToolResultError {
  const friendly = friendlyBrowserMessage(e);
  const raw = (e instanceof Error ? e.message : String(e)).slice(0, 200);
  return {
    success: false,
    tool,
    error: {
      code: (friendly && codeOf(e)) || "BROWSER_ERROR",
      message: friendly ?? "No pude completar la acción en el navegador.",
      ...(e instanceof BrowserError ? {} : { details: raw }),
    },
  };
}
