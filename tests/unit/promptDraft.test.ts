import { describe, it, expect, beforeEach } from "vitest";
import { PromptDraftSession } from "../../src/core/prompt-draft/session.js";

describe("PromptDraftSession", () => {
  let session: PromptDraftSession;

  beforeEach(() => {
    session = new PromptDraftSession();
  });

  it("initializes in COMMAND mode with chatgpt as default target", () => {
    expect(session.getMode()).toBe("COMMAND");
    expect(session.getTargetAI()).toBe("chatgpt");
    expect(session.getText()).toBe("");
  });

  it("appends speech chunks and handles spacing", () => {
    session.append("Quiero que revises mi código de React");
    session.append("y encuentres el error del login.");
    expect(session.getText()).toBe("Quiero que revises mi código de React y encuentres el error del login.");
  });

  it("deletes the last N words", () => {
    session.append("Quiero que revises mi código de React y encuentres el error del login");
    const result = session.deleteLastWords(2);
    expect(result.deleted).toBe("del login");
    expect(session.getText()).toBe("Quiero que revises mi código de React y encuentres el error");
  });

  it("deletes the entire line / sentence", () => {
    session.append("Primera línea.\nSegunda línea.");
    const result = session.deleteLastLine();
    expect(result.deleted).toBe("Segunda línea.");
    expect(session.getText()).toBe("Primera línea.");
  });

  it("replaces words in text", () => {
    session.append("Usa React para construir el componente");
    const ok = session.replace("React", "TypeScript");
    expect(ok).toBe(true);
    expect(session.getText()).toBe("Usa TypeScript para construir el componente");
  });

  it("wraps target text or last phrase in parentheses", () => {
    session.append("Revisa el componente pero no modifiques el backend");
    const ok = session.replace("pero no modifiques el backend", "(pero no modifiques el backend)");
    expect(ok).toBe(true);
    expect(session.getText()).toBe("Revisa el componente (pero no modifiques el backend)");
  });

  it("supports undo and redo", () => {
    session.append("Texto inicial");
    session.append("más texto");
    expect(session.getText()).toBe("Texto inicial más texto");

    expect(session.undo()).toBe(true);
    expect(session.getText()).toBe("Texto inicial");

    expect(session.redo()).toBe(true);
    expect(session.getText()).toBe("Texto inicial más texto");
  });

  it("switches modes between COMMAND, DRAFT, and ADVISORY", () => {
    session.setMode("DRAFT");
    expect(session.getMode()).toBe("DRAFT");

    session.setMode("ADVISORY");
    expect(session.getMode()).toBe("ADVISORY");
    session.setAdvisoryNotes(["Especificar qué librerías usar", "Indicar comportamiento esperado"]);
    expect(session.getAdvisoryNotes().length).toBe(2);
  });
});
