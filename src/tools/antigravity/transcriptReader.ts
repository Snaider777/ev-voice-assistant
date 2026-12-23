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

/** The expression only sees the text up to the last closing tag: each tag left open after it would be searched to the end. */
function withoutThoughts(text: string): string {
  const closed = text.toLowerCase().lastIndexOf("</thought>") + "</thought>".length;
  return text.slice(0, closed).replace(/<thought>[\s\S]*?<\/thought>/gi, "") + text.slice(closed);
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
    const files: Array<{ id: string; file: string; updated: Date }> = [];
    for (const entry of entries) {
      const file = entry.isDirectory() ? this.transcriptPath(entry.name) : null;
      const stats = file && (await fs.promises.stat(file).catch(() => null));
      if (file && stats) files.push({ id: entry.name, file, updated: stats.mtime });
    }
    files.sort((a, b) => b.updated.getTime() - a.updated.getTime());

    const sessions: AntigravitySessionSummary[] = [];
    for (const { id, file, updated } of files) {
      if (sessions.length >= limit) break; // only the ones needed are read
      try {
        const parsed = await this.readTranscriptFile(file);
        sessions.push({
          conversationId: id,
          firstUserPrompt: parsed.firstUserPrompt || "Conversación sin título",
          lastResponse: parsed.lastResponse || "Sin respuesta generada",
          lastUpdated: updated,
          transcriptPath: file,
        });
      } catch {
        // Ignorar si el archivo está bloqueado temporalmente
      }
    }
    return sessions;
  }

  private transcriptPath(conversationId: string): string | null {
    // The id becomes a folder name: it must not leave the brain folder
    if (!/^[\w-]+$/.test(conversationId)) return null;
    const base = path.join(this.brainRoot, conversationId);
    return [path.join(base, ".system_generated", "logs", "transcript.jsonl"), path.join(base, "transcript.jsonl")].find((p) => fs.existsSync(p)) ?? null;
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

    const finalPath = this.transcriptPath(targetConvId);

    if (!finalPath) {
      throw new Error(`TRANSCRIPT_NOT_FOUND: No se encontró transcript para la sesión ${targetConvId}`);
    }

    const parsed = await this.readTranscriptFile(finalPath);

    if (!parsed.lastResponse) {
      throw new Error("NO_RESPONSE_IN_SESSION: La conversación aún no tiene una respuesta del modelo.");
    }

    // Limpiar etiquetas especiales de Antigravity como <thought>, etc.
    let cleanResponse = withoutThoughts(parsed.lastResponse)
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
          const start = text.indexOf("<USER_REQUEST>");
          const end = text.indexOf("</USER_REQUEST>", start);
          firstUserPrompt = (start >= 0 && end >= 0 ? text.slice(start + "<USER_REQUEST>".length, end) : text).trim().slice(0, 150);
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
