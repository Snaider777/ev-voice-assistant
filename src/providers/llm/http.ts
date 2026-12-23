import { LLMError, type ChatRequest, type ChatResponse, type LLMErrorCode } from "./types.js";

export const DEFAULT_TIMEOUT_MS = 60_000;
/** A local model that is not in memory yet took 102 s to answer on a real PC. */
export const COLD_TIMEOUT_MS = 180_000;
/** Reasoning models count their thinking against the output limit; without room they return an empty answer. */
export const THINKING_HEADROOM_TOKENS = 4096;

export function llmError(code: LLMErrorCode, message: string, detail?: unknown): LLMError {
  const err = new LLMError(code, message);
  if (detail !== undefined) err.cause = detail;
  return err;
}

/** One time limit plus the caller's cancel signal for a whole request, body included. */
export class RequestGuard {
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private error?: LLMError;
  private onAbort = () => this.fail(llmError("ABORTED", "Cancelé la consulta."));

  constructor(private who: string, private timeoutMs: number, private userSignal?: AbortSignal) {
    if (userSignal?.aborted) this.onAbort();
    else {
      userSignal?.addEventListener("abort", this.onAbort, { once: true });
      this.touch();
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Restarts the clock. While streaming, the limit applies to the silence between chunks, not to the whole answer. */
  touch(): void {
    if (this.error) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(llmError("TIMEOUT", `${this.who} tardó demasiado en responder.`)), this.timeoutMs);
  }

  /** Rejects as soon as the limit or the cancel arrives, even if `work` ignores the signal. */
  async race<T>(work: Promise<T>): Promise<T> {
    if (this.error) {
      work.catch(() => {});
      throw this.error;
    }
    let onAbort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.error);
      this.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([work, stopped]);
    } catch (e) {
      throw this.error ?? e;
    } finally {
      this.signal.removeEventListener("abort", onAbort);
    }
  }

  done(): void {
    clearTimeout(this.timer);
    this.userSignal?.removeEventListener("abort", this.onAbort);
  }

  private fail(error: LLMError): void {
    if (this.error) return;
    this.error = error;
    this.done();
    this.controller.abort(error);
  }
}

export interface PostOptions {
  /** Name shown to the user in errors, e.g. "Ollama". */
  who: string;
  model: string;
  headers: Record<string, string>;
  body: unknown;
  guard: RequestGuard;
  retryDelayMs?: number;
}

/** POST that returns only successful responses. Redirects are refused so keys and prompts never reach another host. */
export async function postJson(url: string, opts: PostOptions): Promise<Response> {
  const { who, guard } = opts;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await guard.race(
        fetch(url, {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json", ...opts.headers },
          body: JSON.stringify(opts.body),
          signal: guard.signal,
        }),
      );
    } catch (e) {
      throw e instanceof LLMError ? e : llmError("UNREACHABLE", `No pude conectar con ${who}. Comprueba que esté disponible.`, e);
    }
    if (res.ok) return res;
    const body = await guard.race(res.text()).catch((e) => {
      if (e instanceof LLMError) throw e;
      return "";
    });
    // The service is briefly overloaded: one retry
    if (attempt === 0 && [502, 503, 529].includes(res.status)) {
      await guard.race(new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1000)));
      continue;
    }
    throw httpError(res.status, body, who, opts.model);
  }
}

export function httpError(status: number, body: string, who: string, model: string): LLMError {
  // The provider's text goes to `cause` for debugging, never to the user; auth errors may echo part of the key
  const detail = `HTTP ${status}: ${body.slice(0, 300)}`;
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key not valid/i.test(body)) return llmError("AUTH", `${who} rechazó la clave de acceso. Revísala en la configuración.`, `HTTP ${status}`);
  if (status === 402 || status === 429) return llmError("RATE_LIMIT", `${who} llegó a su límite de uso o se quedó sin saldo.`, detail);
  if (status === 404) return llmError("MODEL_NOT_FOUND", `${who} no tiene el modelo "${model}".`, detail);
  if (status === 408 || status === 504) return llmError("TIMEOUT", `${who} tardó demasiado en responder.`, detail);
  if ([502, 503, 529].includes(status)) return llmError("UNREACHABLE", `${who} está saturado o no disponible en este momento.`, detail);
  return llmError("BAD_RESPONSE", `${who} no pudo procesar la consulta (error ${status}).`, detail);
}

export async function readJson<T>(res: Response, guard: RequestGuard, who: string): Promise<T> {
  try {
    return (await guard.race(res.json())) as T;
  } catch (e) {
    throw e instanceof LLMError ? e : llmError("BAD_RESPONSE", `${who} devolvió una respuesta que no entiendo.`, e);
  }
}

/** Yields the `data:` payload of each server-sent event, parsed as JSON. Stops at `[DONE]`, reported through `onDone`. */
export async function* sseEvents<T>(res: Response, guard: RequestGuard, who: string, onDone?: () => void): AsyncGenerator<T> {
  if (!res.body) throw llmError("BAD_RESPONSE", `${who} devolvió una respuesta vacía.`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const parse = (raw: string): T => {
    try {
      return JSON.parse(raw) as T;
    } catch (e) {
      throw llmError("BAD_RESPONSE", `${who} devolvió una respuesta que no entiendo.`, e);
    }
  };
  try {
    while (true) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await guard.race(reader.read());
      } catch (e) {
        throw e instanceof LLMError ? e : llmError("UNREACHABLE", `Se cortó la conexión con ${who}.`, e);
      }
      buffer += chunk.done ? decoder.decode() + "\n\n" : decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        if (line !== "" || data.length === 0) continue;
        const payload = data.join("\n");
        data = [];
        guard.touch();
        if (payload.trim() === "[DONE]") {
          onDone?.();
          return;
        }
        yield parse(payload);
      }
      if (chunk.done) return;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

export function parseToolArguments(raw: string, who: string): unknown {
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw llmError("BAD_RESPONSE", `${who} pidió una acción con datos incompletos.`, e);
  }
}

export function requireContent(res: ChatResponse, who: string): ChatResponse {
  if (!res.content.trim() && !res.toolCalls?.length) throw llmError("BAD_RESPONSE", `${who} no devolvió ninguna respuesta.`);
  return res;
}

export function requireModel(model: string | undefined, who: string): string {
  if (!model || model.startsWith("mock")) throw llmError("MODEL_NOT_FOUND", `No hay un modelo configurado para ${who}. Indícalo en EV_LLM_MODEL.`);
  return model;
}

/** Turns a `chat` that supports `onToken` into an async iterable. Leaving the loop early cancels the request. */
export async function* streamFromChat(chat: (r: ChatRequest) => Promise<ChatResponse>, request: ChatRequest): AsyncGenerator<string> {
  const queue: string[] = [];
  const cancel = new AbortController();
  let wake = () => {};
  let finished = false;
  let failure: unknown;
  chat({
    ...request,
    signal: request.signal ? AbortSignal.any([request.signal, cancel.signal]) : cancel.signal,
    onToken: (t) => {
      request.onToken?.(t);
      queue.push(t);
      wake();
    },
  })
    .catch((e) => (failure = e))
    .finally(() => {
      finished = true;
      wake();
    });
  try {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (finished) break;
      await new Promise<void>((r) => (wake = r));
    }
    if (failure) throw failure;
  } finally {
    cancel.abort();
  }
}
