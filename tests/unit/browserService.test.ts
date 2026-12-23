import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlaywrightBrowserService } from "../../src/tools/browser/playwright.js";
import { gotoOrFail, hostMatches, isYouTubeWatch, normalizeWebUrl } from "../../src/tools/browser/navigation.js";
import { fakePage } from "../helpers/fakePage.js";

type Page = ReturnType<typeof fakePage>;

/** Page with a <video>: answers the scripts that EV runs on YouTube. */
function videoPage(url: string, playing: boolean) {
  const page = fakePage({ url, title: "Video" });
  const video = { playing, time: 0, volume: 1, stuck: false };
  const original = page.evaluate.getMockImplementation()!;
  page.evaluate.mockImplementation(async (fn: unknown, arg?: unknown) => {
    if (typeof fn === "string") {
      if (fn.includes("currentTime")) {
        if (video.stuck) return -1;
        video.playing = true;
        return (video.time += 0.5);
      }
      if (fn.includes("if (true)")) return void (video.playing = true);
      if (fn.includes("if (false)")) return void (video.playing = video.stuck);
      return video.playing;
    }
    if (typeof arg === "number") {
      video.volume = arg;
      return true;
    }
    return original(fn, arg);
  });
  return Object.assign(page, { video });
}

describe("PlaywrightBrowserService", () => {
  let pages: Page[];
  let running: boolean;
  let nextPage: () => Page;
  let brave: any;
  let svc: PlaywrightBrowserService;

  beforeEach(() => {
    pages = [];
    running = true;
    nextPage = () => fakePage({ url: "about:blank" });
    brave = {
      launchOrConnect: vi.fn(async () => void (running = true)),
      connectIfRunning: vi.fn(async () => running),
      isOpen: () => running && pages.length > 0,
      getContext: () => ({ pages: () => pages, newPage: async () => { const p = nextPage(); pages.push(p); return p; } }),
      getPage: async () => pages[0],
      getProfileDir: (u: string) => u,
      getYouTubePage: vi.fn(async (_u: string, url: string) => {
        const p = pages.find((x) => hostMatches(x.url(), "youtube.com")) ?? nextPage();
        if (!pages.includes(p)) { pages.push(p); p.setUrl(url); }
        return p;
      }),
    };
    svc = new PlaywrightBrowserService({ brave });
  });

  it("openTab fails, and closes the tab, when the page did not load", async () => {
    const broken = fakePage({ url: "about:blank" });
    broken.goto.mockRejectedValue(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at https://no.example/"));
    nextPage = () => broken;
    await expect(svc.openTab("alex", "https://no.example/")).rejects.toThrow(/NAVIGATION_FAILED.*no existe/);
    expect(broken.close).toHaveBeenCalled();
  });

  it("closeTab never closes a tab of the user", async () => {
    pages = [fakePage({ url: "https://mail.example/" })];
    await expect(svc.closeTab("alex")).rejects.toThrow(/NO_ACTIVE_TAB/);
    await svc.openTab("alex", "github.com");
    await svc.closeTab("alex");
    expect(pages[0]!.close).not.toHaveBeenCalled();
    expect(pages[1]!.close).toHaveBeenCalled();
  });

  it("reading does not open the browser", async () => {
    running = false;
    await expect(svc.getPageText("alex")).rejects.toThrow(/NO_ACTIVE_TAB/);
    expect(brave.launchOrConnect).not.toHaveBeenCalled();
  });

  it("pause acts on the tab that is playing and returns the real state", async () => {
    const paused = videoPage("https://www.youtube.com/watch?v=1", false);
    const playing = videoPage("https://www.youtube.com/watch?v=2", true);
    pages = [fakePage({ url: "https://www.youtube.com/" }), paused, playing];
    expect(await svc.togglePlayPauseYouTube("alex", false)).toBe(false);
    expect(playing.video.playing).toBe(false);

    playing.video.playing = true;
    playing.video.stuck = true;
    expect(await svc.togglePlayPauseYouTube("alex", false)).toBe(true); // it did not stop
  });

  it("without a video, pause says so and volume opens nothing", async () => {
    pages = [fakePage({ url: "https://www.youtube.com/" })];
    await expect(svc.togglePlayPauseYouTube("alex", false)).rejects.toThrow(/NO_VIDEO/);
    expect(await svc.setYouTubeVolume("alex", 30)).toBe(false);
    running = false;
    expect(await svc.setYouTubeVolume("alex", 30)).toBe(false);
    expect(brave.getYouTubePage).not.toHaveBeenCalled();
    expect(brave.launchOrConnect).not.toHaveBeenCalled();
  });

  it("volume goes to the open video without showing its tab", async () => {
    const p = videoPage("https://www.youtube.com/watch?v=1", true);
    pages = [p];
    expect(await svc.setYouTubeVolume("alex", 30)).toBe(true);
    expect(p.video.volume).toBe(0.3);
    expect(p.bringToFront).not.toHaveBeenCalled();
  });

  it("playYouTube: no connection, no results and a video that does not start are errors", async () => {
    const p = videoPage("https://www.youtube.com/", false);
    pages = [p];
    p.goto.mockRejectedValueOnce(new Error("net::ERR_INTERNET_DISCONNECTED"));
    await expect(svc.playYouTube("alex", "lofi")).rejects.toThrow(/NAVIGATION_FAILED.*internet/);
    await expect(svc.playYouTube("alex", "lofi")).rejects.toThrow(/NO_RESULTS/);
  });

  it("playYouTube returns once the video advances", async () => {
    const p = videoPage("https://www.youtube.com/", false);
    pages = [p];
    const evaluate = p.evaluate.getMockImplementation()!;
    let results = true;
    p.evaluate.mockImplementation(async (fn: unknown, arg?: unknown) => {
      if (typeof fn === "function" && String(fn).includes("ytd-ad-slot-renderer") && results) {
        results = false;
        return { title: "Lofi", href: "https://www.youtube.com/watch?v=9" };
      }
      if (typeof fn === "function") return null;
      return evaluate(fn, arg);
    });
    const info = await svc.playYouTube("alex", "lofi");
    expect(info).toEqual({ url: "https://www.youtube.com/watch?v=9", title: "Lofi" });
    expect(p.video.playing).toBe(true);
  });

  it("an option that is not on the page is not searched as a song", async () => {
    pages = [fakePage({ url: "https://www.youtube.com/" })];
    await expect(svc.playYouTubeOption("alex", 7)).rejects.toThrow(/NO_RESULTS/);
    expect(pages[0]!.goto).not.toHaveBeenCalled();
  });
});

describe("navigation", () => {
  it("only accepts web addresses", () => {
    expect(normalizeWebUrl("github.com")).toBe("https://github.com/");
    expect(normalizeWebUrl("localhost:3000/a")).toBe("http://localhost:3000/a");
    for (const bad of ["file:///C:/x.txt", "javascript:alert(1)", "data:text/html,hola", "chrome://settings", "no es web"]) {
      expect(() => normalizeWebUrl(bad), bad).toThrow(/INVALID_URL/);
    }
  });

  it("compares hosts, not text", () => {
    expect(hostMatches("https://www.youtube.com/watch?v=1", "youtube.com")).toBe(true);
    expect(hostMatches("https://accounts.google.com/?continue=youtube.com", "youtube.com")).toBe(false);
    expect(hostMatches("https://notyoutube.com/", "youtube.com")).toBe(false);
    expect(hostMatches("https://music.youtube.com/", "youtube.com")).toBe(false);
    expect(isYouTubeWatch("https://www.youtube.com/results?search_query=watch")).toBe(false);
  });

  it("an error answer is not a loaded page", async () => {
    const page = fakePage();
    page.goto.mockResolvedValueOnce({ status: () => 404 });
    await expect(gotoOrFail(page, "https://example.com/x")).rejects.toThrow(/404/);
    page.goto.mockResolvedValueOnce({ status: () => 403 }); // login walls and challenges are still a page
    await expect(gotoOrFail(page, "https://example.com/x")).resolves.toBeUndefined();
  });
});
