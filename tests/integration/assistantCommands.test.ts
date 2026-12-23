import { afterEach, describe, expect, it, vi } from "vitest";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createProductivityTools, NoteStore, ReminderStore } from "../../src/tools/productivity/index.js";
import { callTool, fakeTool, testAssistant, type TestAssistantOptions } from "../helpers/testAssistant.js";

let cleanup = () => {};
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});
function setup(options: TestAssistantOptions = {}) {
  const t = testAssistant(options);
  cleanup = t.cleanup;
  return { ...t, say: async (text: string) => (await t.assistant.handleText(text)).text };
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

describe("who is speaking (§6, §11)", () => {
  it.each(["soy amigo de Sam", "no soy Sam", "¿tú crees que soy Sam?", "busca a Sam", "Sam me dijo que llega tarde", "cambia a Sam el turno del lunes", "habla con Sam"])("«%s» does not open Sam's profile", async (text) => {
    const { assistant } = setup();
    await assistant.handleText(text);
    expect(assistant.getActiveUserId()).toBe("alex");
  });

  it.each(["EV, soy Sam", "ahora soy Sam", "cambia a Sam", "hola, soy Sam", "ahora está Sam", "cámbiame al perfil de Sam"])("«%s» does", async (text) => {
    const { assistant } = setup();
    await assistant.handleText(text);
    expect(assistant.getActiveUserId()).toBe("sam");
  });

  it("answers what comes after the name, already as that user", async () => {
    const list = fakeTool("list_notes", { risk: "READ_ONLY", describe: "Tienes 2 notas." });
    const { say, assistant } = setup({ toolList: [list] });
    expect(await say("soy Sam, ¿qué notas tengo?")).toBe("Hola, Sam. Tienes 2 notas.");
    expect(list.calls[0]!.userId).toBe("sam");
    expect(assistant.getActiveUserId()).toBe("sam");
  });

  it.each([
    ["soy Sam qué notas tengo", "Hola, Sam. Tienes 2 notas."],
    ["soy Sam y quiero saber qué notas tengo", "Hola, Sam. Respuesta del modelo."],
    ["cambia a Sam y dime mis notas", "Hola, Sam. Tienes 2 notas."],
  ])("«%s» needs no comma, as in voice", async (text, answer) => {
    const list = fakeTool("list_notes", { risk: "READ_ONLY", describe: "Tienes 2 notas." });
    const { say, memory, requests, assistant } = setup({ toolList: [list] });
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "mi color favorito es el verde" });
    expect(await say(text)).toBe(answer);
    expect(assistant.getActiveUserId()).toBe("sam");
    expect(JSON.stringify(requests)).not.toContain("verde");
  });

  it("asks who speaks when «soy Sam» goes on with something doubtful", async () => {
    const { say, assistant, chat } = setup();
    expect(await say("soy Sam el de siempre")).toBe("¿Eres Alex o Sam?");
    expect(assistant.getActiveUserId()).toBe("alex");
    expect(chat).not.toHaveBeenCalled();
    await say("Sam");
    expect(assistant.getActiveUserId()).toBe("sam");
    // Said by who is already in front, it is a normal sentence
    expect(await say("soy Sam el de siempre")).toBe("Respuesta del modelo.");
  });

  it.each(["sí, soy Sam", "sí, Sam", "no, Sam", "buenos días EV, soy Sam"])("«%s» answers who is speaking", async (text) => {
    const { say, assistant } = setup();
    await say("cambia de perfil");
    await say(text);
    expect(assistant.getActiveUserId()).toBe("sam");
  });

  it("«sí» and «no soy Sam» do not say who is speaking", async () => {
    const { say, assistant } = setup();
    await say("cambia de perfil");
    expect(await say("sí")).toBe("¿Eres Alex o Sam?");
    await say("no soy Sam");
    expect(assistant.getActiveUserId()).toBe("alex");
  });

  it("while dictating, «soy Sam y…» is text of the draft", async () => {
    const { say, assistant } = setup();
    await say("escribe en Antigravity: escribe una carta");
    for (const text of ["soy Sam y necesito vacaciones", "soy Sam el de siempre"]) await say(text);
    expect(assistant.getActiveUserId()).toBe("alex");
    expect(assistant.getPromptSession("alex").getText()).toBe("escribe una carta soy Sam y necesito vacaciones soy Sam el de siempre");
    await say("soy Sam");
    expect(assistant.getActiveUserId()).toBe("sam");
  });

  it("without a profile it asks, and then the name alone is enough", async () => {
    const { say, assistant, chat } = setup({ user: null });
    expect(await say("¿qué recuerdas de mí?")).toMatch(/¿Eres Alex o Sam\?/);
    await say("Sam");
    expect(assistant.getActiveUserId()).toBe("sam");
    expect(chat).not.toHaveBeenCalled();
    // Out of that question, a name is only a word
    await say("Alex");
    expect(assistant.getActiveUserId()).toBe("sam");
  });

  it("the answer to a request that ends after a change of profile is not shown", async () => {
    let finish = () => {};
    const slow = fakeTool("list_notes", { risk: "READ_ONLY", describe: "nota privada", result: () => new Promise((resolve) => (finish = () => resolve({ success: true, tool: "list_notes", data: {} }))) });
    const { say } = setup({ toolList: [slow] });
    const turn = say("¿qué notas tengo?");
    await vi.waitFor(() => expect(slow.calls).toHaveLength(1));
    await say("soy Sam");
    finish();
    expect(await turn).not.toContain("nota privada");
  });
});

describe("confirmations (§34)", () => {
  const send = () => fakeTool("send_message", { risk: "HIGH", confirmation: "Voy a enviar el mensaje a Juan. ¿Lo envío?", describe: "Mensaje enviado a Juan." });
  const write = () => fakeTool("prepare_message", { risk: "MEDIUM", confirmation: "¿Abro el chat de Juan?" });

  it.each(["sí", "claro que sí", "dale", "sí, por favor", "EV, sí"])("«%s» accepts", async (yes) => {
    const tool = write();
    const { say } = setup({ toolList: [tool] });
    await say("dile a Juan que ya voy");
    await say(yes);
    expect(tool.calls).toHaveLength(1);
  });

  it.each(["no", "EV, no", "mejor no", "todavía no", "EV, cancela", "olvídalo", "sí pero mañana", "no sé", "cuéntame algo de los volcanes"])("«%s» does not", async (other) => {
    const tool = write();
    const { say, assistant } = setup({ toolList: [tool] });
    await say("dile a Juan que ya voy");
    await say(other);
    expect(assistant.getPendingConfirmation("alex")).toBeNull();
    await say("sí"); // answers nothing now
    expect(tool.calls).toHaveLength(0);
  });

  it("preparing a message and sending it are two questions", async () => {
    const prepare = fakeTool("prepare_message", { result: { success: true, tool: "prepare_message", data: { draftId: "d1" } }, describe: "Dejé escrito el mensaje para Juan. ¿Quieres que lo envíe?" });
    const final = send();
    const { say } = setup({ toolList: [prepare, final] });
    expect(await say("dile a Juan que ya voy")).toMatch(/¿Quieres que lo envíe\?$/);
    expect(final.calls).toHaveLength(0);
    expect(await say("sí")).toBe("Mensaje enviado a Juan.");
    expect(final.calls).toEqual([{ input: { draftId: "d1" }, userId: "alex" }]);
  });

  it("expires after a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const tool = write();
    const { say, assistant } = setup({ toolList: [tool] });
    await say("dile a Juan que ya voy");
    later(61_000);
    expect(assistant.getPendingConfirmation("alex")).toBeNull();
    await say("sí");
    expect(tool.calls).toHaveLength(0);
  });

  it("the window gets the question and can answer it", async () => {
    const tool = write();
    const { say, assistant, events } = setup({ toolList: [tool] });
    const questions = () => events.filter((e) => e.type === "confirmation");
    await say("dile a Juan que ya voy");
    const pending = assistant.getPendingConfirmation("alex")!;
    expect(pending).toMatchObject({ message: "¿Abro el chat de Juan?", expiresAt: expect.any(Number) });
    expect(questions().at(-1)).toEqual({ type: "confirmation", pending, userId: "alex" });

    expect(await assistant.resolveConfirmation("alex", "otro-id", true)).toBeNull();
    expect(await assistant.resolveConfirmation("sam", pending.id, true)).toBeNull();
    expect(tool.calls).toHaveLength(0);
    expect((await assistant.resolveConfirmation("alex", pending.id, true))!.usedTool).toBe("prepare_message");
    expect(questions().at(-1)).toEqual({ type: "confirmation", pending: null, userId: "alex" });
    expect(await assistant.resolveConfirmation("alex", pending.id, true)).toBeNull();
    expect(tool.calls).toHaveLength(1);
  });

  it("rejecting from the window says that nothing was done", async () => {
    const tool = write();
    const { say, assistant } = setup({ toolList: [tool] });
    await say("dile a Juan que ya voy");
    const { id } = assistant.getPendingConfirmation("alex")!;
    expect((await assistant.resolveConfirmation(id, false)).text).toBe("Cancelado. No hice nada.");
    expect((await assistant.resolveConfirmation(id, true)).text).toMatch(/ya no está activa/);
    expect(tool.calls).toHaveLength(0);
  });

  it.each(["cambia de perfil", "soy Sam el de siempre"])("after «%s», a yes is not for the question that was open before", async (text) => {
    const send = fakeTool("send_message", { risk: "HIGH" });
    const { say, assistant } = setup({ toolList: [send] });
    assistant["pendingConfirmations"].ask("alex", { toolName: "send_message", args: { draftId: "d1" }, message: "¿Lo envío?" });
    expect(await say(text)).toBe("¿Eres Alex o Sam?");
    await say("sí");
    expect(send.calls).toHaveLength(0);
    expect(assistant.getPendingConfirmation("alex")).toBeNull();
  });

  it("a question does not survive a change of profile", async () => {
    const tool = write();
    const { say, assistant } = setup({ toolList: [tool] });
    await say("dile a Juan que ya voy");
    await say("soy Sam");
    expect(await say("sí")).not.toContain("prepare_message");
    await say("soy Alex");
    await say("sí");
    expect(tool.calls).toHaveLength(0);
    expect(assistant.getPendingConfirmation("alex")).toBeNull();
  });
});

describe("memory commands (§29)", () => {
  it("deletes exactly what was asked, after showing it", async () => {
    const { say, memory } = setup();
    await say("recuerda que mi café favorito es el de Tarrazú");
    await say("recuerda que trabajo en Cartago");
    expect(await say("olvida lo del café")).toBe('Voy a olvidar: "mi café favorito es el de Tarrazú". ¿Lo borro?');
    expect(memory.count()).toBe(2);
    await say("sí");
    expect(memory.recallForUser("alex").map((e) => e.content)).toEqual(["trabajo en Cartago"]);
    expect(await say("olvida lo de la piscina")).toMatch(/No tengo ningún recuerdo/);
  });

  it("«olvida eso» deletes what was just saved, and asks when it was not in this session", async () => {
    const { say, memory } = setup();
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "viejo" });
    expect(await say("olvida eso")).toMatch(/viejo.+¿Lo borro\?/);
    await say("no");
    await say("recuerda que uso Linux");
    expect(await say("olvida eso")).toBe('Olvidado: "uso Linux"');
    expect(memory.recallForUser("alex").map((e) => e.content)).toEqual(["viejo"]);
  });

  it("each user only sees and deletes their own, and shared ones stay", async () => {
    const { say, memory } = setup();
    await say("recuerda solo para mí que mi clave es azul");
    await say("recuerda para los dos: comprar pan");
    await say("soy Sam");
    expect(await say("¿qué recuerdas de mí?")).not.toContain("azul");
    expect(await say("¿qué recuerdas de la clave?")).toMatch(/No tengo nada/);
    expect(await say("olvida todo")).toMatch(/No hay recuerdos tuyos/);
    await say("soy Alex");
    await say("olvida todo lo que sabes de mí");
    await say("sí");
    expect(memory.listAll().map((e) => e.content)).toEqual(["comprar pan"]);
  });

  it.each(["¿recuerda que te dije algo ayer?", "esa canción me recuerda a mi infancia", "¿recuerdas la película de anoche?"])("«%s» is not something to remember", async (text) => {
    const { say, memory } = setup();
    await say(text);
    expect(memory.count()).toBe(0);
  });

  it("a private memory that mentions «para los dos» stays private", async () => {
    const { say, memory } = setup();
    await say("recuerda que compré entradas para los dos como sorpresa de aniversario");
    expect(memory.recallForUser("alex")).toHaveLength(1);
    expect(memory.recallForUser("sam")).toHaveLength(0);
  });

  it("«olvida eso, mejor pon música» deletes nothing", async () => {
    const { say, memory } = setup();
    await say("recuerda que uso Linux");
    await say("olvida eso, mejor pon música");
    expect(memory.count()).toBe(1);
  });

  it("a shared memory just saved can be undone", async () => {
    const { say, memory } = setup();
    await say("recuerda para los dos: comprar pan");
    await say("olvida eso");
    expect(memory.count()).toBe(0);
  });

  it("says so when it could not be saved", async () => {
    const { say, memory } = setup();
    vi.spyOn(memory, "lastWriteError", "get").mockReturnValue(new Error("disk full"));
    expect(await say("recuerda que uso Linux")).toMatch(/no pude guardarlo en el disco/);
    // What was deleted is still on the disk: it is not lost, it comes back
    expect(await say("olvida eso")).toMatch(/^Olvidado: "uso Linux"\. Ojo: .+ puede volver/);
  });

  it("does nothing with memory turned off", async () => {
    const { say, memory } = setup({ configure: (c) => (c.memory.enabled = false) });
    expect(await say("recuerda que uso Linux")).toMatch(/desactivada/);
    expect(memory.count()).toBe(0);
  });

  it.each([
    ["recuerda esto para mí", false], ["recuerda esto para los dos", true], ["recuerda esto", false], ["Memoriza para ambos.", true], ["guarda en tu memoria", false],
    ["recuerda esto solamente para mí", false], ["recuerda esto para nosotros dos", true], ["recuerda que", false],
  ])("«%s» asks what, and keeps for whom", async (text, shared) => {
    const { say, memory } = setup();
    expect(await say(text)).toBe("¿Qué quieres que recuerde?");
    expect(memory.count()).toBe(0);
    await say("que la clave del wifi está en la nevera");
    expect(memory.listAll()).toMatchObject([{ content: "la clave del wifi está en la nevera", ownerType: shared ? "SHARED" : "USER", ownerId: "alex" }]);
  });

  it.each([
    ["recuerda para mi hermana el libro azul", "para mi hermana el libro azul"], ["recuerda para todos los lunes sacar la basura", "para todos los lunes sacar la basura"],
    ["recuerda para mí que odio el frío", "odio el frío"], ["recuerda para mi que odio el frío", "odio el frío"],
  ])("«%s» is private, with all its words", async (text, content) => {
    const { say, memory } = setup();
    await say(text);
    expect(memory.listAll()).toMatchObject([{ content, ownerType: "USER", ownerId: "alex" }]);
  });

  it.each(["no", "no importa", "envíalo", "¿qué hora es?", "abre Word", "soy Sam"])("«%s» after that question saves nothing", async (text) => {
    const { say, memory } = setup({ toolList: [fakeTool("launch_application"), fakeTool("get_time", { risk: "READ_ONLY" })] });
    await say("recuerda esto");
    const answer = await say(text);
    if (text === "no") expect(answer).toBe("Bien, no guardé nada.");
    await say("mañana llueve");
    expect(memory.count()).toBe(0);
  });

  it("the question about what to remember does not wait for ever", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { say, memory } = setup();
    await say("recuerda esto para los dos");
    later(3 * 60_000);
    await say("mi hermana se llama Ana");
    expect(memory.count()).toBe(0);
  });

  it("preferences and warnings still reach the model with more than six memories", async () => {
    const { say, memory, requests } = setup();
    const mine = ["soy alérgico al maní", "prefiero respuestas cortas", ...Array.from({ length: 8 }, (_, i) => `dato corto ${i}`)];
    for (const content of mine) await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content });
    await say("dame una receta de galletas");
    for (const content of mine) expect(requests[0]!.messages[0]!.content).toContain(content);
  });

  it("one very long memory is still sent", async () => {
    const { say, memory, requests } = setup();
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: `mi rutina: ${"correr ".repeat(300)}` });
    await say("cuéntame un cuento");
    expect(requests[0]!.messages[0]!.content).toContain("mi rutina");
  });

  it("only related memories go to the model when there are many, and never another user's", async () => {
    const { say, memory, requests } = setup();
    for (let i = 0; i < 40; i++) await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: `planta número ${i}, que riego los jueves por la tarde` });
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "mi perro se llama Lucas" });
    await memory.remember({ ownerType: "USER", ownerId: "sam", category: "USER_PREFERENCE", content: "el perro de Sam es Toby" });
    await say("ayúdame a escribir algo bonito para mi perro");
    const system = requests[0]!.messages[0]!.content;
    expect(system).toContain("Lucas");
    expect(system).not.toContain("Toby");
    expect(system).not.toContain("planta número 0,");
    expect(system).toContain("planta número 39,");
  });
});

describe("questions about another person of the house (§12, §32)", () => {
  it.each(["¿cuál es el color favorito de Alex?", "qué estaba buscando Alex", "¿qué recuerdas de Alex?", "qué notas tiene Alex"])("«%s» is private: no web search, no model, no hint", async (text) => {
    const web = fakeTool("web_research", { risk: "READ_ONLY" });
    const { say, memory, chat } = setup({ user: "sam", toolList: [web] });
    await memory.remember({ ownerType: "USER", ownerId: "alex", category: "USER_PREFERENCE", content: "mi color favorito es el verde" });
    const answer = await say(text);
    expect(answer).toBe("Lo que cada persona me cuenta es privado, así que desde tu sesión no puedo consultar nada de Alex.");
    expect(web.calls).toHaveLength(0);
    expect(chat).not.toHaveBeenCalled();
  });

  it("answers with what is shared, or with what this user saved", async () => {
    const { say, memory } = setup({ user: "sam" });
    await memory.remember({ ownerType: "SHARED", category: "SHARED_MEMORY", content: "el cumpleaños de Alex es el 3 de mayo" });
    expect(await say("¿cuándo es el cumpleaños de Alex?")).toContain("3 de mayo");
  });

  it.each(["¿qué le regalo a Alex?", "¿cómo se escribe Alex?", "¿cuál es la mejor canción de Alex Turner?"])("«%s» is a normal question", async (text) => {
    expect(await setup({ user: "sam" }).say(text)).toBe("Respuesta del modelo.");
  });
});

describe("a yes that nobody asked for", () => {
  it("says there is nothing pending, unless EV had asked something", async () => {
    const { say, chat } = setup({ model: [{ content: "¿Quieres que te cuente más?" }, { content: "Claro, sigo." }] });
    expect(await say("sí")).toBe("No hay ninguna pregunta pendiente. ¿Qué necesitas?");
    expect(chat).not.toHaveBeenCalled();
    await say("háblame de los volcanes");
    expect(await say("sí")).toBe("Claro, sigo.");
  });

  it("a late yes is told that the question expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const tool = fakeTool("open_file", { risk: "HIGH" });
    const { assistant, say } = setup({ toolList: [tool] });
    assistant["pendingConfirmations"].ask("alex", { toolName: "open_file", args: {}, message: "¿Lo abro?" });
    later(61_000);
    expect(assistant.getPendingConfirmation("alex")).toBeNull();
    expect(await say("sí")).toContain("ya venció");
    expect(tool.calls).toHaveLength(0);
  });
});

it("the clock answers in the language of the question (§16)", async () => {
  const clock = fakeTool("get_time", { risk: "READ_ONLY" });
  const { say } = setup({ toolList: [clock] });
  expect(await say("what time is it?")).toMatch(/^It's \d+:\d\d\s[AP]M\.$/);
  expect(await say("¿qué hora es?")).toMatch(/^(Son las|Es la) /);
});

describe("reminders", () => {
  /** With the real tools, whose rules a fake one does not have. */
  function household(options: TestAssistantOptions = {}) {
    const t = setup(options);
    const reminders = new ReminderStore(t.dir);
    const notes = new NoteStore(t.dir);
    for (const tool of Object.values(createProductivityTools({ reminders, notes }))) t.tools.register(tool);
    return { ...t, reminders: () => reminders.list("alex").map((r) => r.text), notes: () => notes.list("alex").map((n) => n.text) };
  }

  it("asks when, and creates it with the answer", async () => {
    const { say, reminders } = household();
    expect(await say("recuérdame comprar pan")).toBe("¿Para cuándo te lo recuerdo?");
    expect(await say("mañana a las 9")).toBe("Listo, te lo recuerdo mañana a las 9:00: comprar pan.");
    expect(reminders()).toEqual(["comprar pan"]);
  });

  it.each(["recuérdame qué día es la boda", "recuérdame cómo se llama el restaurante", "recuérdame"])("«%s» goes to the model", async (text) => {
    const { say, reminders } = household();
    expect(await say(text)).toBe("Respuesta del modelo.");
    expect(reminders()).toEqual([]);
  });

  it("says that it can only warn once, and asks first", async () => {
    const { say, reminders } = household();
    expect(await say("recuérdame todos los días a las 23:59 tomar la pastilla")).toMatch(/^Solo puedo avisarte una vez: .+ a las 23:59, "tomar la pastilla"\. ¿Lo creo\?$/);
    expect(reminders()).toEqual([]);
    await say("créalo");
    expect(reminders()).toEqual(["tomar la pastilla"]);
  });

  it("the same when the time comes in the answer", async () => {
    const { say, reminders } = household();
    expect(await say("recuérdame tomar agua cada 2 horas")).toBe("Solo puedo avisarte una vez. ¿Para cuándo te lo recuerdo?");
    expect(await say("todos los días")).toBe("Solo puedo avisarte una vez. ¿Para cuándo te lo recuerdo?");
    expect(await say("todos los lunes a las 9")).toBe('Solo puedo avisarte una vez: el lunes a las 9, "tomar agua". ¿Lo creo?');
    await say("sí");
    expect(reminders()).toEqual(["tomar agua"]);
  });

  it("in SAFE, the question says the time and not the whole answer", async () => {
    const { say } = household({ user: "sam" });
    await say("recuérdame comprar pan");
    expect(await say("mejor mañana a las 9")).toBe('Voy a crear el recordatorio "comprar pan" para mañana a las 9:00. ¿Lo creo?');
  });

  it("the model cannot promise a repetition either", async () => {
    const { say, reminders } = household({ model: [callTool("create_reminder", { text: "tomar agua", when: "cada 2 horas" })] });
    expect(await say("necesito una alarma para tomar agua")).toMatch(/^Solo puedo avisarte una vez/);
    expect(reminders()).toEqual([]);
  });

  it("nor leave it in the text without saying so", async () => {
    const { say } = household({ model: [callTool("create_reminder", { text: "tomar agua todos los días", when: "mañana a las 9" })] });
    expect(await say("necesito una alarma para tomar agua")).toBe("Listo, te lo recuerdo mañana a las 9:00: tomar agua todos los días. Solo puedo avisarte esa vez.");
  });

  it("a note and a reminder in one sentence are two things", async () => {
    const { say, reminders, notes } = household();
    expect(await say("anota que falta leche y recuérdame mañana a las 9 pagar la luz")).toBe("Listo, guardé la nota.\n\nListo, te lo recuerdo mañana a las 9:00: pagar la luz.");
    expect(notes()).toEqual(["falta leche"]);
    expect(reminders()).toEqual(["pagar la luz"]);
    expect(await say("anota comprar pan y recuérdame llamar a Sam")).toBe("Listo, guardé la nota.\n\n¿Para cuándo te lo recuerdo?");
    await say("mañana a las 10");
    expect(reminders()).toEqual(["pagar la luz", "llamar a Sam"]);
  });

  it.each(["anota comprar pan y busca las llaves del carro", "anota comprar pan y pon la mesa"])("«%s» is one note", async (text) => {
    const { say, notes } = household({ browser: new MockBrowserService() });
    await say(text);
    expect(notes()).toEqual([text.replace("anota ", "")]);
  });

  it("what follows a colon is all the note", async () => {
    const { say, notes } = household({ browser: new MockBrowserService() });
    await say("Anota: sube el volumen y pon música");
    expect(notes()).toEqual(["sube el volumen y pon música"]);
  });

  it("«me llamo Sam» introduces someone only while nobody is active", async () => {
    const fresh = household({ user: null });
    expect(await fresh.say("me llamo Sam")).toContain("Sam");
    expect(fresh.assistant.getActiveUserId()).toBe("sam");
    const alex = household();
    await alex.say("me llamo Sam");
    expect(alex.assistant.getActiveUserId()).toBe("alex");
  });

  it("two in the morning is not two in the afternoon", async () => {
    const { say } = household();
    expect(await say("recuérdame mañana a las 5 de la mañana salir al aeropuerto")).toBe("Listo, te lo recuerdo mañana a las 5:00 de la mañana: salir al aeropuerto.");
  });

  it("another request drops the question", async () => {
    const tool = fakeTool("create_reminder");
    const { say } = setup({ toolList: [tool] });
    await say("recuérdame comprar pan");
    await say("¿por qué el cielo es azul?");
    await say("mañana a las 9");
    expect(tool.calls).toHaveLength(0);
  });
});

describe("browser actions", () => {
  it("what is playing says whose it is", async () => {
    const { say, events } = setup({ browser: new MockBrowserService(), user: "alex" });
    await say("pon Ojitos Lindos en YouTube");
    const playing = events.filter((e) => e.type === "nowPlaying");
    expect(playing.length).toBeGreaterThan(0);
    expect(playing.every((e) => e.userId === "alex")).toBe(true);
  });

  it("opens pages in the profile of who asked, with permission in SAFE", async () => {
    const browser = new MockBrowserService();
    const { say } = setup({ browser });
    expect(await say("abre GitHub")).toBe("Listo, abrí GitHub.");
    expect(browser.isOpen("sam")).toBe(false);
    await say("soy Sam");
    expect(await say("abre GitHub")).toMatch(/\?$/);
    expect(browser.isOpen("sam")).toBe(false);
    await say("sí");
    expect(browser.isOpen("sam")).toBe(true);
  });

  it("a failure is told naturally and is not counted as done", async () => {
    const browser = new MockBrowserService();
    vi.spyOn(browser, "navigate").mockRejectedValue(new Error("page.goto: net::ERR_CONNECTION_REFUSED at chrome-error://"));
    vi.spyOn(browser, "playYouTube").mockRejectedValue(new Error("locator.click: Timeout 30000ms exceeded"));
    const { assistant } = setup({ browser });
    for (const text of ["abre GitHub", "pon Ojitos Lindos en YouTube"]) {
      const res = await assistant.handleText(text);
      expect(res.text).not.toMatch(/net::|locator|Timeout|Listo|Reproduciendo/);
      expect(res.usedTool).toBeUndefined();
    }
  });
});

describe("dictating prompts", () => {
  function withChatGPT(adapter: object) {
    const browser = new MockBrowserService();
    browser.getChatGPTAdapter = () => adapter as never;
    return browser;
  }

  it("does not send an empty prompt, nor claim it when the page fails", async () => {
    const sendPrompt = vi.fn().mockRejectedValue(new Error("locator.click: Timeout"));
    const { say, assistant } = setup({ browser: withChatGPT({ writePrompt: vi.fn(), sendPrompt }) });
    await say("escribe en ChatGPT");
    expect(await say("envíalo")).toMatch(/vacío/);
    expect(sendPrompt).not.toHaveBeenCalled();
    await say("resume este libro");
    const failed = await assistant.handleText("envíalo");
    expect(failed.text).toMatch(/No pude enviar el prompt a ChatGPT.*sigue guardado/);
    expect(failed.usedTool).toBeUndefined();
    expect(assistant.getPromptSession("alex").getText()).toBe("resume este libro");
  });

  it("the draft of one user is not the other's", async () => {
    const { say, assistant } = setup({ browser: withChatGPT({ writePrompt: vi.fn(), sendPrompt: vi.fn() }) });
    await say("escribe en ChatGPT: mi plan secreto");
    await say("cambia a Sam");
    expect(assistant.getPromptSession("sam").getText()).toBe("");
  });

  it("after someone else was in front, «sí» does not send the draft, and «envíalo» still does", async () => {
    const sendPrompt = vi.fn();
    const { say } = setup({ browser: withChatGPT({ writePrompt: vi.fn(), sendPrompt }) });
    await say("escribe en ChatGPT: mi plan secreto");
    await say("cambia a Sam");
    await say("cambia a Alex");
    await say("sí");
    expect(sendPrompt).not.toHaveBeenCalled();
    expect(await say("envíalo")).toBe("Listo, envié el prompt a ChatGPT.");
  });

  it("for Antigravity it says it was copied only when it was", async () => {
    const copyText = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { say } = setup({ copyText });
    await say("escribe en Antigravity: arregla los tests");
    expect(await say("envíalo")).toMatch(/No pude copiar/);
    expect(await say("envíalo")).toMatch(/Copié la instrucción/);
    expect(copyText).toHaveBeenLastCalledWith("arregla los tests");
  });

  it.each(["envía un correo cuando termines cada una", "que esté listo para producción en enero", "ahora agrega un saludo formal", "para cada idea da un ejemplo"])("«%s» is part of the text, not an order", async (dictated) => {
    const sendPrompt = vi.fn();
    const { say, assistant } = setup({ browser: withChatGPT({ writePrompt: vi.fn(), sendPrompt }), toolList: [fakeTool("get_time", { risk: "READ_ONLY" })] });
    await say("escribe en ChatGPT: haz tres tareas");
    await say(dictated);
    expect(assistant.getPromptSession("alex").getMode()).toBe("DRAFT");
    expect(assistant.getPromptSession("alex").getText()).toBe(`haz tres tareas ${dictated}`);
    expect(sendPrompt).not.toHaveBeenCalled();
  });

  it("does not offer what it cannot do", async () => {
    const { say, assistant } = setup();
    expect(await say("escribe en Claude: hola")).toMatch(/Claude todavía no/);
    expect(assistant.getPromptSession("alex").getMode()).toBe("COMMAND");
  });
});

describe("found files", () => {
  const search = () => fakeTool("search_files_fuzzy", { risk: "READ_ONLY", result: { success: true, tool: "search_files_fuzzy", data: { query: "x", count: 1, results: [{ name: "reporte.pdf", fullPath: "C:\\docs\\reporte.pdf" }] } }, describe: "Encontré reporte.pdf." });

  it("uploads the exact file, asking first, and only for who found it", async () => {
    const upload = fakeTool("upload_file_to_ai", { risk: "HIGH", confirmation: "Voy a subir reporte.pdf a ChatGPT. ¿Lo subo?" });
    const { say } = setup({ toolList: [search(), upload] });
    await say("busca el archivo reporte.pdf");
    expect(await say("súbelo a ChatGPT")).toBe("Voy a subir reporte.pdf a ChatGPT. ¿Lo subo?");
    await say("sí");
    expect(upload.calls).toEqual([expect.objectContaining({ input: expect.objectContaining({ path: "C:\\docs\\reporte.pdf", target: "chatgpt" }) })]);
    await say("soy Sam");
    await say("súbelo a ChatGPT");
    expect(upload.calls).toHaveLength(1);
  });

  it("does not upload a file it did not find", async () => {
    const none = fakeTool("search_files_fuzzy", { risk: "READ_ONLY", result: { success: true, tool: "search_files_fuzzy", data: { query: "x", count: 0, results: [] } } });
    const upload = fakeTool("upload_file_to_ai", { risk: "HIGH" });
    const { say } = setup({ toolList: [none, upload], browser: new MockBrowserService() });
    expect(await say("sube el archivo reporte.pdf a chatgpt")).toMatch(/no subí nada/);
    expect(upload.calls).toHaveLength(0);
  });
});

describe("tools chosen by the model for the window", () => {
  it("the action pending from the model can be answered by id", async () => {
    const app = fakeTool("launch_application", { risk: "MEDIUM", confirmation: "¿Abro la calculadora?" });
    const { say, assistant } = setup({ toolList: [app], model: [callTool("launch_application", { appName: "Calculadora" })] });
    await say("necesito la calculadora");
    await assistant.resolveConfirmation("alex", assistant.getPendingConfirmation("alex")!.id, true);
    expect(app.calls).toHaveLength(1);
  });
});
