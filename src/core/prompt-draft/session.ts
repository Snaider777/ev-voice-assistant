import type { PromptSessionMode, TargetAIProvider, PromptDraftSnapshot, PromptDraftConfig } from "./types.js";

export class PromptDraftSession {
  private mode: PromptSessionMode = "COMMAND";
  private targetAI: TargetAIProvider = "chatgpt";
  private currentText = "";
  private undoStack: PromptDraftSnapshot[] = [];
  private redoStack: PromptDraftSnapshot[] = [];
  private advisoryNotes: string[] = [];
  private maxHistorySize: number;
  private lastActivityAt = Date.now();

  constructor(config?: PromptDraftConfig) {
    this.maxHistorySize = config?.maxHistorySize ?? 30;
  }

  getMode(): PromptSessionMode {
    return this.mode;
  }

  setMode(mode: PromptSessionMode): void {
    this.mode = mode;
    this.lastActivityAt = Date.now();
  }

  getTargetAI(): TargetAIProvider {
    return this.targetAI;
  }

  setTargetAI(target: TargetAIProvider): void {
    this.targetAI = target;
  }

  getText(): string {
    return this.currentText;
  }

  getLastActivity(): number {
    return this.lastActivityAt;
  }

  private saveSnapshot(description: string): void {
    this.undoStack.push({
      text: this.currentText,
      timestamp: Date.now(),
      description,
    });
    if (this.undoStack.length > this.maxHistorySize) {
      this.undoStack.shift();
    }
    // New action invalidates redo stack
    this.redoStack = [];
    this.lastActivityAt = Date.now();
  }

  /**
   * Appends text, adding proper spacing if needed
   */
  append(chunk: string): string {
    const trimmed = chunk.trim();
    if (!trimmed) return this.currentText;

    this.saveSnapshot(`append: ${trimmed.slice(0, 20)}`);

    if (!this.currentText) {
      this.currentText = trimmed;
    } else {
      const needsSpace = !this.currentText.endsWith(" ") && !/^[,.;:!?]/.test(trimmed);
      this.currentText = `${this.currentText}${needsSpace ? " " : ""}${trimmed}`;
    }
    return this.currentText;
  }

  /**
   * Deletes the last N words
   */
  deleteLastWords(count: number): { deleted: string; remaining: string } {
    if (count <= 0 || !this.currentText) {
      return { deleted: "", remaining: this.currentText };
    }

    this.saveSnapshot(`delete ${count} words`);

    const words = this.currentText.trim().split(/\s+/);
    if (words.length <= count) {
      const deleted = this.currentText;
      this.currentText = "";
      return { deleted, remaining: "" };
    }

    const remainingWords = words.slice(0, words.length - count);
    const deletedWords = words.slice(words.length - count);

    this.currentText = remainingWords.join(" ");
    return {
      deleted: deletedWords.join(" "),
      remaining: this.currentText,
    };
  }

  /**
   * Deletes the last line or clause
   */
  deleteLastLine(): { deleted: string; remaining: string } {
    if (!this.currentText) return { deleted: "", remaining: "" };

    this.saveSnapshot("delete last line");

    const lines = this.currentText.split(/\r?\n/);
    if (lines.length > 1) {
      const deleted = lines.pop() ?? "";
      this.currentText = lines.join("\n").trim();
      return { deleted, remaining: this.currentText };
    }

    // If no newline, delete last sentence by period/punctuation
    const sentences = this.currentText.split(/(?<=[.!?])\s+/);
    if (sentences.length > 1) {
      const deleted = sentences.pop() ?? "";
      this.currentText = sentences.join(" ").trim();
      return { deleted, remaining: this.currentText };
    }

    const deleted = this.currentText;
    this.currentText = "";
    return { deleted, remaining: "" };
  }

  /**
   * Replaces target text with replacement
   */
  replace(target: string, replacement: string): boolean {
    if (!target || !this.currentText) return false;

    const regex = new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    if (!regex.test(this.currentText)) {
      return false;
    }

    this.saveSnapshot(`replace "${target}" with "${replacement}"`);
    this.currentText = this.currentText.replace(regex, replacement);
    return true;
  }

  /**
   * Wraps the given target or the last clause in parentheses
   */
  wrapInParentheses(target?: string): boolean {
    if (!this.currentText) return false;

    if (target && target.trim()) {
      const trimmedTarget = target.trim();
      const idx = this.currentText.toLowerCase().lastIndexOf(trimmedTarget.toLowerCase());
      if (idx === -1) return false;

      this.saveSnapshot(`wrap "${trimmedTarget}" in parentheses`);
      const before = this.currentText.slice(0, idx);
      const matched = this.currentText.slice(idx, idx + trimmedTarget.length);
      const after = this.currentText.slice(idx + trimmedTarget.length);
      this.currentText = `${before}(${matched})${after}`;
      return true;
    }

    // Default: wrap the last sentence or last phrase
    this.saveSnapshot("wrap last phrase in parentheses");
    const lastPunctuation = Math.max(
      this.currentText.lastIndexOf("."),
      this.currentText.lastIndexOf(","),
      this.currentText.lastIndexOf(";")
    );

    if (lastPunctuation !== -1 && lastPunctuation < this.currentText.length - 1) {
      const before = this.currentText.slice(0, lastPunctuation + 1);
      const toWrap = this.currentText.slice(lastPunctuation + 1).trim();
      if (toWrap) {
        this.currentText = `${before} (${toWrap})`;
        return true;
      }
    }

    this.currentText = `(${this.currentText})`;
    return true;
  }

  /**
   * Undo last modification
   */
  undo(): boolean {
    if (this.undoStack.length === 0) return false;

    const snapshot = this.undoStack.pop()!;
    this.redoStack.push({
      text: this.currentText,
      timestamp: Date.now(),
      description: "redo point",
    });
    this.currentText = snapshot.text;
    this.lastActivityAt = Date.now();
    return true;
  }

  /**
   * Redo previously undone modification
   */
  redo(): boolean {
    if (this.redoStack.length === 0) return false;

    const snapshot = this.redoStack.pop()!;
    this.undoStack.push({
      text: this.currentText,
      timestamp: Date.now(),
      description: "undo point",
    });
    this.currentText = snapshot.text;
    this.lastActivityAt = Date.now();
    return true;
  }

  /**
   * Clears the current draft completely
   */
  clear(): void {
    if (this.currentText) {
      this.saveSnapshot("clear draft");
      this.currentText = "";
    }
  }

  /**
   * Word and character metrics
   */
  getMetrics(): { words: number; characters: number } {
    const trimmed = this.currentText.trim();
    if (!trimmed) return { words: 0, characters: 0 };
    return {
      words: trimmed.split(/\s+/).length,
      characters: trimmed.length,
    };
  }

  /**
   * Advisory suggestions for prompt formulation
   */
  setAdvisoryNotes(notes: string[]): void {
    this.advisoryNotes = notes;
  }

  getAdvisoryNotes(): string[] {
    return [...this.advisoryNotes];
  }
}
