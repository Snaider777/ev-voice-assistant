import { describe, expect, it, vi } from "vitest";
import { WhatsAppSelectors as S, WhatsAppWeb, pickContact } from "../../src/tools/messaging/whatsapp.js";

/** WhatsApp Web reduced to its behaviour: a chat list, one open chat, a text box and sent bubbles. */
function fakeWhatsApp(opts: { names?: string[]; loggedIn?: boolean; loads?: boolean } = {}) {
  const w = {
    url: "https://web.whatsapp.com/",
    names: opts.names ?? ["Sam", "Trabajo"],
    open: "",
    composer: "",
    bubbles: [] as Array<{ id: string; text: string; pending: boolean }>,
    onSend: () => {
      w.bubbles.push({ id: `m${w.bubbles.length + 1}`, text: w.composer, pending: false });
      w.composer = "";
    },
    sendClicks: 0,
    hasSendButton: true,
  };
  const loggedIn = opts.loggedIn ?? true;
  const locator = (sel: string) => {
    const self: any = {
      first: () => self,
      waitFor: async () => {
        if (opts.loads === false) throw new Error("Timeout");
      },
      count: async () => (sel === S.ready ? (loggedIn ? 1 : 0) : sel === S.composer ? (w.open ? 1 : 0) : 0),
      fill: async (text: string) => {
        if (sel === S.composer) w.composer = text;
      },
      innerText: async () => (sel === S.composer ? w.composer : ""),
      allInnerTexts: async () => (sel === S.openChat && w.open ? [w.open, "en línea"] : []),
      evaluateAll: async () => w.names,
      nth: (i: number) => ({ click: async () => void (w.open = w.names[i]!) }),
      click: async () => {
        if (sel !== S.send || !w.hasSendButton) throw new Error("Timeout");
        w.sendClicks++;
        w.onSend();
      },
    };
    return self;
  };
  const page = {
    url: () => w.url,
    goto: vi.fn(async (u: string) => {
      w.url = u;
      w.open = "+506 8888 1234";
    }),
    locator,
    evaluate: async () => ({ count: w.bubbles.length, id: w.bubbles.at(-1)?.id ?? "", text: w.bubbles.at(-1)?.text ?? "", pending: w.bubbles.at(-1)?.pending ?? false }),
  };
  const host = { getOrOpenTab: vi.fn(async () => page as never) };
  return { w, page, host, app: new WhatsAppWeb(host, async () => {}) };
}

const TEXT = "Ya terminé el proyecto.\n¿Lo revisas?";

describe("WhatsApp Web (§27)", () => {
  it("writes the draft in the right chat without sending it", async () => {
    const { w, app, host } = fakeWhatsApp();
    expect(await app.writeDraft("alex", "sam", TEXT)).toEqual({ chat: "Sam" });
    expect(host.getOrOpenTab).toHaveBeenCalledWith("alex", "web.whatsapp.com", expect.any(String));
    expect(w.composer).toBe(TEXT);
    expect(w.sendClicks).toBe(0);
  });

  it("sends only after the bubble appears as sent", async () => {
    const { w, app } = fakeWhatsApp();
    await app.writeDraft("alex", "Sam", TEXT);
    await app.send("alex", { chat: "Sam", to: "sam" }, TEXT);
    expect(w.bubbles.map((b) => b.text)).toEqual([TEXT]);
    expect(w.sendClicks).toBe(1);
  });

  it("goes back to the confirmed chat if another one is open", async () => {
    const { w, app } = fakeWhatsApp();
    await app.writeDraft("alex", "Sam", TEXT);
    w.open = "Trabajo";
    w.composer = "";
    await app.send("alex", { chat: "Sam", to: "Sam" }, TEXT);
    expect(w.open).toBe("Sam");
    expect(w.bubbles).toHaveLength(1);
  });

  it("never claims a send that did not happen", async () => {
    const cases: Array<[string, (w: ReturnType<typeof fakeWhatsApp>["w"]) => void]> = [
      ["SEND_FAILED", (w) => void (w.hasSendButton = false)],
      ["SEND_FAILED", (w) => void (w.onSend = () => {})],
      ["SEND_NOT_CONFIRMED", (w) => void (w.onSend = () => void (w.composer = ""))],
      ["SEND_QUEUED", (w) => void (w.onSend = () => { w.bubbles.push({ id: "x", text: w.composer, pending: true }); w.composer = ""; })],
      ["DRAFT_CHANGED", (w) => void (w.composer = "otra cosa que escribí yo")],
    ];
    for (const [code, breakIt] of cases) {
      const { w, app } = fakeWhatsApp();
      await app.writeDraft("alex", "Sam", TEXT);
      breakIt(w);
      await expect(app.send("alex", { chat: "Sam", to: "Sam" }, TEXT), code).rejects.toMatchObject({ code });
    }
  });

  it("an older identical message does not count as the new one", async () => {
    const { w, app } = fakeWhatsApp();
    w.bubbles.push({ id: "old", text: TEXT, pending: false });
    await app.writeDraft("alex", "Sam", TEXT);
    w.onSend = () => void (w.composer = "");
    await expect(app.send("alex", { chat: "Sam", to: "Sam" }, TEXT)).rejects.toMatchObject({ code: "SEND_NOT_CONFIRMED" });
  });

  it("does not click send once cancelled", async () => {
    const { w, app } = fakeWhatsApp();
    await app.writeDraft("alex", "Sam", TEXT);
    await expect(app.send("alex", { chat: "Sam", to: "Sam" }, TEXT, AbortSignal.abort())).rejects.toMatchObject({ code: "CANCELLED" });
    expect(w.sendClicks).toBe(0);
  });

  it("keeps a text the user was writing, but replaces its own draft", async () => {
    const { w, app } = fakeWhatsApp();
    w.open = "Sam";
    w.composer = "borrador del usuario";
    await expect(app.writeDraft("alex", "Sam", TEXT)).rejects.toMatchObject({ code: "COMPOSER_NOT_EMPTY" });
    expect(w.composer).toBe("borrador del usuario");
    w.composer = "";
    await app.writeDraft("alex", "Sam", TEXT);
    await app.writeDraft("alex", "Sam", "Mejor mañana");
    expect(w.composer).toBe("Mejor mañana");
  });

  it("explains a missing session or a page that does not load", async () => {
    await expect(fakeWhatsApp({ loggedIn: false }).app.writeDraft("alex", "Sam", TEXT)).rejects.toMatchObject({ code: "WHATSAPP_NOT_LOGGED_IN" });
    await expect(fakeWhatsApp({ loads: false }).app.writeDraft("alex", "Sam", TEXT)).rejects.toMatchObject({ code: "WHATSAPP_NOT_LOADED" });
  });

  it("opens a phone number directly, without the text in the address", async () => {
    const { app, page } = fakeWhatsApp();
    expect((await app.writeDraft("alex", "+506 8888-1234", TEXT)).chat).toBe("+506 8888 1234");
    expect(page.goto.mock.calls[0]![0]).toBe("https://web.whatsapp.com/send?phone=50688881234");
  });

  it("chooses a contact only when there is no doubt", () => {
    expect(pickContact("sam", ["Sam Trabajo", "Sam"])).toBe("Sam");
    expect(pickContact("Álex", ["Alex Mora", "Samuel"])).toBe("Alex Mora");
    expect(() => pickContact("sam", ["Sam Trabajo", "Sam Casa"])).toThrow(/AMBIGUOUS_CONTACT.*Sam Trabajo, Sam Casa/);
    expect(() => pickContact("sam", ["Samuel"])).toThrow(/CONTACT_NOT_FOUND/);
  });
});
