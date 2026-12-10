import { describe, it, expect } from "vitest";
import { MessagingStore } from "../../src/tools/messaging/store.js";
import { createMessagingTools } from "../../src/tools/messaging/index.js";
import { MockBrowserService } from "../../src/tools/browser/mock.js";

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
  it("prepare_message LOW, send_message HIGH", async () => {
    const store = new MessagingStore();
    const browser = new MockBrowserService("./data/browser");
    let active: string | null = "alex";
    const tools = createMessagingTools(store, browser, () => active);
    expect(tools["prepare_message"]!.riskLevel).toBe("LOW");
    expect(tools["send_message"]!.riskLevel).toBe("HIGH");
    expect(tools["fill_form"]!.riskLevel).toBe("MEDIUM");

    const res = await tools["prepare_message"]!.execute({ to: "Juan", text: "ya terminé el proyecto" });
    expect(res.success).toBe(true);
    const draftId = (res as unknown as { data: { draftId: string } }).data.draftId;
    expect(draftId).toBeDefined();

    // send requires owner
    active = "sam";
    const bad = await tools["send_message"]!.execute({ draftId });
    expect(bad.success).toBe(false);
    active = "alex";
    const ok = await tools["send_message"]!.execute({ draftId });
    expect(ok.success).toBe(true);
  });

  it("fill_form with submit creates pending", async () => {
    const store = new MessagingStore();
    const browser = new MockBrowserService("./data/browser");
    const tools = createMessagingTools(store, browser, () => "alex");
    await browser.openEdge("alex");
    const res = await tools["fill_form"]!.execute({ fields: { "#name": "EV" }, submit: true });
    expect(res.success).toBe(true);
    const data = (res as unknown as { data: { pendingId?: string } }).data;
    expect(data.pendingId).toBeDefined();
  });
});
