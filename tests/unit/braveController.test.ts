import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BraveController, profileFolderName } from "../../src/tools/browser/controllers/brave.js";
import { fakePage } from "../helpers/fakePage.js";

/** Simulated machine: each launched Brave takes a free port and writes it in its profile folder. */
function fakeMachine() {
  const running = new Map<number, { dir: string; ws: string; pages: any[] }>();
  const launches: string[][] = [];
  const connected: string[] = [];
  let nextPort = 50001;
  let recent: string[] = [];
  const deps = {
    findBrave: () => "C:\\Brave\\brave.exe",
    isBraveRunning: () => false,
    spawnBrave: (_exe: string, args: string[]) => {
      launches.push(args);
      const dir = args.find((a) => a.startsWith("--user-data-dir="))!.slice("--user-data-dir=".length);
      const port = nextPort++;
      const ws = `/devtools/browser/${port}-id`;
      running.set(port, { dir, ws, pages: [fakePage({ url: "about:blank" })] });
      fs.writeFileSync(path.join(dir, "DevToolsActivePort"), `${port}\n${ws}`);
    },
    debuggerUrl: async (port: number) => {
      const b = running.get(port);
      return b ? `ws://127.0.0.1:${port}${b.ws}` : null;
    },
    recentTabs: async () => recent,
    connect: async (endpoint: string) => {
      connected.push(endpoint);
      const b = running.get(Number(new URL(endpoint).port))!;
      const context = { pages: () => b.pages, newPage: async () => { const p = fakePage({ url: "about:blank" }); b.pages.push(p); return p; } };
      return { contexts: () => [context], isConnected: () => true, close: async () => {}, on: () => {} };
    },
    sleep: async () => {},
  };
  return { deps, running, launches, connected, setRecent: (r: string[]) => void (recent = r) };
}

describe("BraveController — one profile and one port per user (§12, §25)", () => {
  let base: string;
  beforeEach(() => void (base = fs.mkdtempSync(path.join(os.tmpdir(), "ev-brave-"))));
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  it("users whose ids collided in the old hash get different browsers", async () => {
    const m = fakeMachine();
    const ctrl = new BraveController({ profileBase: base, deps: m.deps });
    await ctrl.launchOrConnect("alex");
    await ctrl.launchOrConnect("guest6"); // same hashed port as "alex" before
    expect(m.launches).toHaveLength(2);
    expect(m.launches[0]).toContain("--remote-debugging-port=0");
    expect(m.connected).toEqual(["http://127.0.0.1:50001", "http://127.0.0.1:50002"]);
    expect(ctrl.getContext("alex")).not.toBe(ctrl.getContext("guest6"));
  });

  it("does not connect when the saved port now belongs to another profile", async () => {
    const m = fakeMachine();
    const ctrl = new BraveController({ profileBase: base, deps: m.deps });
    await ctrl.launchOrConnect("alex");
    // Sam's file is old and points to the port that Alex's Brave uses now
    fs.mkdirSync(path.join(base, "sam"), { recursive: true });
    fs.writeFileSync(path.join(base, "sam", "DevToolsActivePort"), "50001\n/devtools/browser/old-id");
    expect(await ctrl.connectIfRunning("sam")).toBe(false);
    await ctrl.launchOrConnect("sam");
    expect(m.connected.at(-1)).toBe("http://127.0.0.1:50002");
  });

  it("reconnects to the user's own Brave after EV restarts", async () => {
    const m = fakeMachine();
    await new BraveController({ profileBase: base, deps: m.deps }).launchOrConnect("alex");
    const again = new BraveController({ profileBase: base, deps: m.deps });
    expect(await again.connectIfRunning("alex")).toBe(true);
    expect(m.launches).toHaveLength(1);
  });

  it("parallel commands open the browser once", async () => {
    const m = fakeMachine();
    const ctrl = new BraveController({ profileBase: base, deps: m.deps });
    await Promise.all([ctrl.launchOrConnect("alex"), ctrl.getPage("alex"), ctrl.launchOrConnect("alex")]);
    expect(m.launches).toHaveLength(1);
    expect(m.connected).toHaveLength(1);
  });

  it("folder names never collide nor leave the profile store", () => {
    expect(profileFolderName("alex")).toBe("alex");
    const names = ["alex", "Alex", "ALEX", "../sam", "sam", "a/b", "a_b", "con"].map((id) => profileFolderName(id).toLowerCase());
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).not.toMatch(/[\\/]|\.\./);
  });

  it("getPage returns the most recently used tab", async () => {
    const m = fakeMachine();
    const ctrl = new BraveController({ profileBase: base, deps: m.deps });
    await ctrl.launchOrConnect("alex");
    m.running.get(50001)!.pages = [fakePage({ url: "https://a.example/" }), fakePage({ url: "https://b.example/" }), fakePage({ url: "https://c.example/" })];
    m.setRecent(["https://b.example/", "https://a.example/"]);
    expect((await ctrl.getPage("alex")).url()).toBe("https://b.example/");
  });

  it("getOrOpenTab compares the host and reports a page that does not load", async () => {
    const m = fakeMachine();
    const ctrl = new BraveController({ profileBase: base, deps: m.deps });
    await ctrl.launchOrConnect("alex");
    const decoy = fakePage({ url: "https://www.google.com/search?q=youtube.com" });
    const blank = fakePage({ url: "about:blank" });
    m.running.get(50001)!.pages = [decoy, blank];
    expect(await ctrl.getYouTubePage("alex")).toBe(blank);

    blank.setUrl("about:blank");
    blank.goto.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
    await expect(ctrl.getSpotifyPage("alex")).rejects.toThrow(/NAVIGATION_FAILED/);
  });
});
