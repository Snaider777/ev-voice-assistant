import { describe, it, expect } from "vitest";
import { MessagingStore } from "../../src/tools/messaging/store.js";
import { createMessagingTools } from "../../src/tools/messaging/index.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { BrowserError } from "../../src/tools/browser/errors.js";

describe("MessagingStore isolation §27", () => {
  it("drafts isolated per user", () => {
    const store = new MessagingStore();
    const d1 = store.createDraft({ to: "Juan", text: "hola", userId: "alex" });
    const d2 = store.createDraft({ to: "Juan", text: "hey", userId: "sam" });
    expect(store.listDrafts("alex").length).toBe(1);
    expect(store.listDrafts("sam").length).toBe(1);
    expect(store.getDraftForUser(d1.id, "sam")).toBeUndefined();
    expect(store.getDraftForUser(d1.id, "alex")?.to).toBe("Juan");
  });

  it("pending confirmation isolated", () => {
    const store = new MessagingStore();
    const p = store.createPending({ userId: "alex", action: "send_message", payload: {}, message: "¿Lo envío?" });
    expect(store.getPending(p.id)?.userId).toBe("alex");
    expect(() => store.consumePending(p.id, "sam")).toThrow(/FORBIDDEN/);
    const consumed = store.consumePending(p.id, "alex");
    expect(consumed?.id).toBe(p.id);
    expect(store.getPending(p.id)).toBeUndefined();
  });

  it("markSent only owner", () => {
    const store = new MessagingStore();
    const d = store.createDraft({ to: "X", text: "y", userId: "alex" });
    expect(() => store.markSent(d.id, "sam")).toThrow(/FORBIDDEN/);
    store.markSent(d.id, "alex");
    expect(store.getDraft(d.id)?.status).toBe("sent");
  });
});

describe("Messaging tools §27", () => {
  const alex = { userId: "alex" };
  const sam = { userId: "sam" };
  function setup() {
    const store = new MessagingStore();
    const browser = new MockBrowserService("./data/browser");
    const tools = createMessagingTools(store, browser);
    const prepare = async (input: Record<string, unknown>, ctx = alex) => (await tools["prepare_message"]!.execute(input, ctx)) as any;
    return { store, browser, tools, prepare };
  }

  it("prepare_message LOW, send_message HIGH", async () => {
    const { store, browser, tools, prepare } = setup();
    expect(tools["prepare_message"]!.riskLevel).toBe("LOW");
    expect(tools["send_message"]!.riskLevel).toBe("HIGH");
    expect(tools["fill_form"]!.riskLevel).toBe("MEDIUM");
    expect(tools["submit_form"]!.riskLevel).toBe("HIGH");

    const res = await prepare({ to: "Sam", text: "ya terminé el proyecto" });
    expect(res.success).toBe(true);
    const { draftId } = res.data;
    expect(browser.whatsAppDrafts.get("alex")).toEqual({ chat: "Sam", text: "ya terminé el proyecto" });
    expect(browser.whatsAppSent).toEqual([]);
    expect(tools["send_message"]!.confirmation!({ draftId })).toBe('Voy a enviar por WhatsApp a Sam: "ya terminé el proyecto". ¿Lo envío?');

    // Only the owner can send it, whoever the active session is
    expect((await tools["send_message"]!.execute({ draftId }, sam)).success).toBe(false);
    expect((await tools["send_message"]!.execute({ draftId })).success).toBe(false);
    const ok = (await tools["send_message"]!.execute({ draftId }, alex)) as any;
    expect(ok.success).toBe(true);
    expect(tools["send_message"]!.describe!(ok.data, { draftId })).toBe("Mensaje enviado a Sam.");
    expect(browser.whatsAppSent).toEqual([{ userId: "alex", chat: "Sam", text: "ya terminé el proyecto" }]);
    expect(store.getDraft(draftId)?.status).toBe("sent");
    expect(await tools["send_message"]!.execute({ draftId }, alex)).toMatchObject({ success: false, error: { code: "ALREADY_SENT" } });
  });

  it("a failed send is never reported as sent and can be retried", async () => {
    const { store, browser, tools, prepare } = setup();
    const { draftId } = (await prepare({ to: "Sam", text: "hola" })).data;
    browser.whatsAppError = new BrowserError("SEND_FAILED", "WhatsApp no envió el mensaje.");
    expect(await tools["send_message"]!.execute({ draftId }, alex)).toMatchObject({ success: false, error: { code: "SEND_FAILED" } });
    expect(store.getDraft(draftId)?.status).toBe("draft");
    browser.whatsAppError = null;
    expect((await tools["send_message"]!.execute({ draftId }, alex)).success).toBe(true);
  });

  it("a doubtful send is reported as doubtful and not repeated", async () => {
    const { browser, tools, prepare } = setup();
    const { draftId } = (await prepare({ to: "Sam", text: "hola" })).data;
    browser.whatsAppError = new BrowserError("SEND_NOT_CONFIRMED", "No pude confirmarlo.");
    expect((await tools["send_message"]!.execute({ draftId }, alex)).success).toBe(false);
    browser.whatsAppError = null;
    expect(await tools["send_message"]!.execute({ draftId }, alex)).toMatchObject({ success: false, error: { code: "SEND_NOT_CONFIRMED" } });
    expect(browser.whatsAppSent).toEqual([]);
  });

  it("other channels are not supported and nothing is prepared", async () => {
    const { store, browser, prepare } = setup();
    expect(await prepare({ to: "Sam", text: "hola", channel: "telegram" })).toMatchObject({ success: false, error: { code: "NOT_SUPPORTED" } });
    expect(store.listDrafts("alex")).toEqual([]);
    expect(browser.isOpen("alex")).toBe(false);
    for (const channel of ["WhatsApp Web", "wasap", "whatsapp"]) expect((await prepare({ to: "Sam", text: "hola", channel })).success, channel).toBe(true);
  });

  it("no draft remains when WhatsApp could not write it, nor without a browser", async () => {
    const { store, browser, prepare } = setup();
    browser.whatsAppError = new BrowserError("CONTACT_NOT_FOUND", "No encontré a \"X\" en WhatsApp.");
    expect(await prepare({ to: "X", text: "hola" })).toMatchObject({ success: false, error: { code: "CONTACT_NOT_FOUND" } });
    expect(store.latestDraft("alex")).toBeUndefined();
    const res = await createMessagingTools(store)["prepare_message"]!.execute({ to: "Sam", text: "hola" }, alex);
    expect(res).toMatchObject({ success: false, error: { code: "BROWSER_NOT_AVAILABLE" } });
  });

  it("fill_form uses the given fields and sending is a separate HIGH step", async () => {
    const { browser, tools } = setup();
    await browser.openEdge("alex");
    const fields = { Nombre: "Alex", Correo: "alex@example.com" };
    expect(tools["fill_form"]!.confirmation!({ fields })).toContain('Nombre: "Alex"');
    expect(await tools["submit_form"]!.execute({}, alex)).toMatchObject({ success: false, error: { code: "NO_FORM" } });
    expect(await tools["fill_form"]!.execute({ fields }, alex)).toMatchObject({ success: true, data: { submitted: false } });
    expect(browser.forms.get("alex")).toEqual({ fields, submitted: false });
    expect((await tools["submit_form"]!.execute({}, alex)).success).toBe(true);
    expect(browser.forms.get("alex")!.submitted).toBe(true);
    expect(tools["fill_form"]!.inputSchema.safeParse({ fields: {} }).success).toBe(false);
  });
});
