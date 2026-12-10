import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface AntigravitySessionSummary {
  conversationId: string;
  firstUserPrompt: string;
  lastResponse: string;
  lastUpdated: Date;
  transcriptPath: string;
}

export class AntigravityTranscriptReader {
  private brainRoot: string;

  constructor(brainRoot?: string) {
    if (brainRoot) {
      this.brainRoot = path.resolve(brainRoot);
    } else {
      // Ruta predeterminada en Windows: C:\Users\<user>\.gemini\antigravity\brain
      this.brainRoot = path.join(os.homedir(), ".gemini", "antigravity", "brain");
    }
  }

  getBrainPath(): string {
    return this.brainRoot;
  }

  /**
   * Lista las sesiones recientes de Antigravity ordenadas por fecha de actualización
   */
  async listSessions(limit: number = 5): Promise<AntigravitySessionSummary[]> {
    if (!fs.existsSync(this.brainRoot)) {
      return [];
    }

    const entries = await fs.promises.readdir(this.brainRoot, { withFileTypes: true });
    const sessions: AntigravitySessionSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const convId = entry.name;
      // Posibles ubicaciones de transcript
      const transcriptPath = path.join(this.brainRoot, convId, ".system_generated", "logs", "transcript.jsonl");
      const fallbackPath = path.join(this.brainRoot, convId, "transcript.jsonl");

      const finalPath = fs.existsSync(transcriptPath) ? transcriptPath : (fs.existsSync(fallbackPath) ? fallbackPath : null);
      if (!finalPath) continue;

      try {
        const stats = await fs.promises.stat(finalPath);
        const parsed = await this.readTranscriptFile(finalPath);

        sessions.push({
          conversationId: convId,
          firstUserPrompt: parsed.firstUserPrompt || "Conversación sin título",
          lastResponse: parsed.lastResponse || "Sin respuesta generada",
          lastUpdated: stats.mtime,
          transcriptPath: finalPath,
        });
      } catch {
        // Ignorar si el archivo está bloqueado temporalmente
      }
    }

    sessions.sort((a, b) => b.lastUpdated.getTime() - a.lastUpdated.getTime());
    return sessions.slice(0, limit);
  }

  /**
   * Busca sesiones en Antigravity por coincidencia de texto en la primera instrucción o tema
   */
  async searchSessions(query: string, limit: number = 5): Promise<AntigravitySessionSummary[]> {
    const all = await this.listSessions(30);
    const cleanQ = query.toLowerCase().replace(/^(?:la|el|a\s+la|al)\s+/i, "").trim();
    if (!cleanQ) return all.slice(0, limit);

    // Soporte para selección ordinal: "primera", "1", "segunda", "2", etc.
    const ordinalMap: Record<string, number> = {
      "primera": 0, "primero": 0, "1": 0, "uno": 0,
      "segunda": 1, "segundo": 1, "2": 1, "dos": 1,
      "tercera": 2, "tercero": 2, "3": 2, "tres": 2,
      "cuarta": 3, "cuarto": 3, "4": 3, "cuatro": 3,
      "quinta": 4, "quinto": 4, "5": 4, "cinco": 4,
    };
    if (ordinalMap[cleanQ] !== undefined) {
      const idx = ordinalMap[cleanQ]!;
      if (all[idx]) {
        return [all[idx]!];
      }
    }

    const scored = all.map((s) => {
      const text = s.firstUserPrompt.toLowerCase();
      let score = 0;
      if (text.includes(cleanQ)) score += 10;
      const qWords = cleanQ.split(/\s+/).filter((w) => w.length > 2);
      for (const w of qWords) {
        if (text.includes(w)) score += 2;
      }
      return { session: s, score };
    });

    return scored
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((item) => item.session)
      .slice(0, limit);
  }

  /**
   * Obtiene la última respuesta del asistente de una conversación específica o la más reciente
   */
  async getLatestAssistantResponse(conversationId?: string): Promise<{
    conversationId: string;
    lastResponse: string;
    summaryForVoice: string;
  }> {
    let targetConvId = conversationId;

    if (!targetConvId) {
      const recent = await this.listSessions(1);
      if (recent.length === 0) {
        throw new Error("NO_SESSIONS_FOUND: No se encontraron conversaciones activas en Antigravity.");
      }
      targetConvId = recent[0].conversationId;
    }

    const transcriptPath = path.join(this.brainRoot, targetConvId, ".system_generated", "logs", "transcript.jsonl");
    const fallbackPath = path.join(this.brainRoot, targetConvId, "transcript.jsonl");
    const finalPath = fs.existsSync(transcriptPath) ? transcriptPath : (fs.existsSync(fallbackPath) ? fallbackPath : null);

    if (!finalPath) {
      throw new Error(`TRANSCRIPT_NOT_FOUND: No se encontró transcript para la sesión ${targetConvId}`);
    }

    const parsed = await this.readTranscriptFile(finalPath);

    if (!parsed.lastResponse) {
      throw new Error("NO_RESPONSE_IN_SESSION: La conversación aún no tiene una respuesta del modelo.");
    }

    // Limpiar etiquetas especiales de Antigravity como <thought>, etc.
    let cleanResponse = parsed.lastResponse
      .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
      .replace(/```[\s\S]*?```/gi, "Bloque de código omitido para la lectura por voz.")
      .trim();

    if (cleanResponse.length > 1000) {
      cleanResponse = cleanResponse.slice(0, 1000) + "...";
    }

    const summaryForVoice = `En Antigravity, la respuesta generada dice: ${cleanResponse}`;

    return {
      conversationId: targetConvId,
      lastResponse: parsed.lastResponse,
      summaryForVoice,
    };
  }

  private async readTranscriptFile(filePath: string): Promise<{
    firstUserPrompt: string;
    lastResponse: string;
  }> {
    const raw = await fs.promises.readFile(filePath, "utf-8");
    const lines = raw.split("\n").filter(l => l.trim().length > 0);

    let firstUserPrompt = "";
    let lastResponse = "";

    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (!firstUserPrompt && (item.type === "USER_INPUT" || item.source === "USER_EXPLICIT")) {
          // Extraer texto limpio de USER_REQUEST si existe
          const text = item.content || "";
          const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
          firstUserPrompt = (match ? match[1] : text).trim().slice(0, 150);
        }

        if (item.type === "PLANNER_RESPONSE" || item.source === "MODEL") {
          if (item.content && typeof item.content === "string") {
            lastResponse = item.content;
          }
        }
      } catch {}
    }

    return { firstUserPrompt, lastResponse };
  }
}
