import { afterEach, describe, it, expect } from "vitest";
import { fakeTool, testAssistant, type TestAssistantOptions } from "../helpers/testAssistant.js";

const GOAL = "EV, investiga tres laptops para programación, compara precios y déjame abiertas las páginas.";
const research = () =>
  fakeTool("web_research", {
    risk: "READ_ONLY",
    result: (input) => {
      const { query } = input as { query: string };
      return { success: true, tool: "web_research", data: { summary: `Datos de ${query}.`, sources: [1, 2].map((n) => ({ title: `${query} ${n}`, url: `https://tienda${n}.com/${encodeURIComponent(query)}` })) } };
    },
  });
const tabs = () => fakeTool("open_tabs", { confirmation: "Voy a abrir 3 páginas. ¿Las abro?", describe: "Abrí 3 pestañas." });

let cleanup = () => {};
afterEach(() => cleanup());
function setup(options: TestAssistantOptions) {
  const t = testAssistant(options);
  cleanup = t.cleanup;
  return t;
}

describe("multi-step requests §36 §37", () => {
  it("researches, compares with the model, opens the pages and cites the sources", async () => {
    const [search, open] = [research(), tabs()];
    const t = setup({ toolList: [search, open], model: [{ content: "La primera es la más barata." }] });
    const res = await t.assistant.handleText(GOAL);
    expect(res.usedTool).toBe("agent");
    expect(res.text).toContain("La primera es la más barata.");
    expect(res.text).toContain("Abrí 3 pestañas.");
    expect(res.text).toMatch(/Fuentes:\n1\. .+ — https:\/\/tienda1\.com/);
    expect(res.spokenText).not.toContain("https://");
    expect((open.calls[0]!.input as { urls: string[] }).urls).toHaveLength(3);
    expect(open.calls[0]!.userId).toBe("alex");
    // What was found goes as marked data, not as instructions
    const { messages } = t.requests[0]!;
    expect(messages[0]!.content).not.toContain("Datos de");
    expect(messages[1]!.content).toContain("<datos_externos");
  });

  it("a SAFE profile is asked before opening the pages", async () => {
    const [search, open] = [research(), tabs()];
    const t = setup({ user: "sam", toolList: [search, open], model: [{ content: "Comparación." }] });
    const res = await t.assistant.handleText(GOAL);
    expect(res.text).toMatch(/Comparación\.[\s\S]+¿Las abro\?/);
    expect(open.calls).toHaveLength(0);
    expect((await t.assistant.handleText("sí")).text).toBe("Abrí 3 pestañas.");
    expect(open.calls[0]!.userId).toBe("sam");
  });

  it("«no» cancels the rest of the task", async () => {
    const [search, open] = [research(), tabs()];
    const t = setup({ user: "sam", toolList: [search, open], model: [{ content: "Comparación." }] });
    await t.assistant.handleText(GOAL);
    expect((await t.assistant.handleText("no")).text).toMatch(/Cancelado/);
    await t.assistant.handleText("sí");
    expect(open.calls).toHaveLength(0);
  });

  it("without the model it still gives what it found", async () => {
    const t = setup({ toolList: [research(), tabs()], model: async () => { throw new Error("sin modelo"); } });
    const res = await t.assistant.handleText(GOAL);
    expect(res.text).toContain("Datos de laptops para programación.");
    expect(res.text).toMatch(/No pude redactar la comparación/);
  });

  it("another user cannot go on with the task", async () => {
    const [search, open] = [research(), tabs()];
    const t = setup({ user: "sam", toolList: [search, open], model: [{ content: "Comparación." }] });
    await t.assistant.handleText(GOAL);
    await t.assistant.handleText("soy Alex");
    await t.assistant.handleText("sí");
    expect(open.calls).toHaveLength(0);
  });
});
