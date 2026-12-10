import type { LLMProvider, ChatRequest, ChatResponse } from "./types.js";

/**
 * Gemini native provider — usa SDK oficial @google/generative-ai (§21).
 * Modelo por defecto: gemini-1.5-flash (rápido, barato, bueno para voz).
 */
export class GeminiLLMProvider implements LLMProvider {
  readonly name = "gemini";
  private apiKey: string;
  private modelName: string;

  constructor(apiKey?: string, modelName = "gemini-1.5-flash") {
    const key = apiKey ?? process.env.GEMINI_API_KEY ?? process.env.EV_LLM_API_KEY ?? process.env.GOOGLE_API_KEY ?? "";
    if (!key || key.trim().length < 10) {
      throw new Error("GEMINI_NO_API_KEY: Configura GEMINI_API_KEY o EV_LLM_API_KEY en .env (https://aistudio.google.com/app/api-keys)");
    }
    const trimmed = key.trim();
    // Detecta API key con formato inválido (Gemini usa AIza..., no AQ...)
    if (trimmed.startsWith("AQ.")) {
      console.warn("[EV][llm] Tu GEMINI_API_KEY empieza con 'AQ.' — las keys de Gemini empiezan con 'AIza'. Esta key es inválida y causará 404. Revisa https://aistudio.google.com/app/api-keys");
    }
    this.apiKey = trimmed;
    let rawModel = process.env.EV_LLM_MODEL && process.env.EV_LLM_MODEL !== "mock-model" ? process.env.EV_LLM_MODEL : modelName;
    if (rawModel.includes("mock")) rawModel = modelName;
    // Auto-corrección: gemini-3.6-flash no existe → fallback a 2.0-flash
    const validModels = ["gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-1.5-flash", "gemini-1.5-pro", "gemini-1.5-flash-latest"];
    const isValid = validModels.some((v) => rawModel === v || rawModel.startsWith(v));
    if (rawModel.includes("3.") || rawModel.includes("3.6") || !isValid) {
      const fallback = "gemini-2.0-flash";
      console.warn(`[EV][llm] Modelo "${rawModel}" no reconocido, usando fallback "${fallback}"`);
      rawModel = fallback;
    }
    this.modelName = rawModel;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    // @ts-ignore — optional dep, solo se carga si se usa gemini
    const mod = await import("@google/generative-ai");
    const { GoogleGenerativeAI } = mod as unknown as { GoogleGenerativeAI: new (k: string) => { getGenerativeModel: (o: unknown) => unknown } };
    const genAI = new GoogleGenerativeAI(this.apiKey);
    let model = (genAI as unknown as { getGenerativeModel: (o: { model: string }) => { generateContent: (p: unknown) => Promise<{ response: { text: () => string } }> } }).getGenerativeModel({ model: this.modelName });

    // Mapea historial: system → primer user, assistant → model, user → user
    // Gemini solo tiene "user" y "model" (no "system" ni "assistant")
    const history: Array<{ role: string; parts: Array<{ text: string }> }> = [];
    let systemPreamble = "";

    for (const m of request.messages) {
      if (m.role === "system") {
        systemPreamble += (systemPreamble ? "\n\n" : "") + m.content;
      } else if (m.role === "assistant") {
        history.push({ role: "model", parts: [{ text: m.content }] });
      } else if (m.role === "user") {
        // Si hay systemPreamble y es el primer user, lo antepone
        const content = systemPreamble && history.length === 0 ? `${systemPreamble}\n\n${m.content}` : m.content;
        if (systemPreamble && history.length === 0) systemPreamble = "";
        history.push({ role: "user", parts: [{ text: content }] });
      }
    }

    // Si quedó systemPreamble sin user (ej. solo system), inyéctalo como primer user
    if (systemPreamble && history.length === 0) {
      history.push({ role: "user", parts: [{ text: systemPreamble }] });
    } else if (systemPreamble && history.length > 0) {
      // Si system no se pudo anteponer, lo añade al primer user existente si no se hizo
      // Ya se manejó arriba, pero por si queda algo, lo ignora (Gemini lo tolera mejor como user)
    }

    // El último mensaje es el que genera; lo separamos para generateContent
    const last = history.pop();
    if (!last) throw new Error("GEMINI_EMPTY_HISTORY");

    // Si history tiene contenido, lo pasamos como chat history via startChat; si no, directo
    let text: string;
    let retries = 2;
    while (true) {
      try {
        if (history.length > 0) {
          const chat = (model as unknown as { startChat: (o: { history: unknown[] }) => { sendMessage: (t: string) => Promise<{ response: { text: () => string } }> } }).startChat({ history });
          const result = await chat.sendMessage(last.parts[0]!.text);
          text = result.response.text();
        } else {
          const result = await (model as unknown as { generateContent: (p: string | unknown) => Promise<{ response: { text: () => string } }> }).generateContent(last.parts[0]!.text);
          text = result.response.text();
        }
        break; // Éxito
      } catch (err: any) {
        const msg = err.message ?? "";
        // 404 = modelo no existe → fallback automático a 1.5-flash
        if (msg.includes("404") || msg.includes("not found") || msg.includes("not supported")) {
          if (this.modelName !== "gemini-1.5-flash") {
            console.warn(`[EV][llm] Modelo ${this.modelName} no encontrado, reintentando con gemini-1.5-flash`);
            this.modelName = "gemini-1.5-flash";
            model = (genAI as unknown as { getGenerativeModel: (o: { model: string }) => { generateContent: (p: unknown) => Promise<{ response: { text: () => string } }> } }).getGenerativeModel({ model: this.modelName }) as typeof model;
            retries--;
            continue;
          }
        }
        if (retries > 0 && msg.includes("503")) {
          retries--;
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        throw err;
      }
    }

    if (!text) throw new Error("GEMINI_EMPTY_RESPONSE");

    return { content: text.trim() };
  }

  async *stream(request: ChatRequest): AsyncIterable<string> {
    const res = await this.chat(request);
    for (const word of res.content.split(" ")) {
      yield word + " ";
    }
  }
}
