import { describe, it, expect } from "vitest";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { createBrowserTools } from "../../src/tools/browser/tools.js";

describe("BrowserAutomationService — isolated profiles §25", () => {
  it("isolated profile dirs per user", () => {
    const svc = new MockBrowserService("./data/browser");
    expect(svc.getProfileDir("alex")).toContain("alex");
    expect(svc.getProfileDir("sam")).toContain("sam");
    expect(svc.getProfileDir("alex")).not.toBe(svc.getProfileDir("sam"));
  });

  it("openEdge and tabs isolated between users", async () => {
    const svc = new MockBrowserService("./data/browser");
    await svc.openEdge("alex");
    await svc.navigate("alex", "https://github.com");
    await svc.openEdge("sam");
    await svc.navigate("sam", "https://www.youtube.com");

    expect(await svc.getCurrentUrl("alex")).toBe("https://github.com");
    expect(await svc.getCurrentUrl("sam")).toBe("https://www.youtube.com");
    expect(svc.isOpen("alex")).toBe(true);
    expect(svc.isOpen("sam")).toBe(true);

    const tabsAlex = await svc.listTabs("alex");
    const tabsSam = await svc.listTabs("sam");
    expect(tabsAlex[0]!.url).toBe("https://github.com");
    expect(tabsSam[0]!.url).toBe("https://www.youtube.com");
  });

  it("openTab and closeTab", async () => {
    const svc = new MockBrowserService("./data/browser");
    await svc.openEdge("alex");
    await svc.openTab("alex", "https://example.com/a");
    await svc.openTab("alex", "https://example.com/b");
    let tabs = await svc.listTabs("alex");
    expect(tabs.length).toBe(3); // blank + a + b
    await svc.closeTab("alex");
    tabs = await svc.listTabs("alex");
    expect(tabs.length).toBe(2);
  });

  it("search builds Google URL", async () => {
    const svc = new MockBrowserService("./data/browser");
    await svc.openEdge("alex");
    const info = await svc.search("alex", "React tutorial");
    expect(info.url).toContain("google.com/search");
    expect(info.url).toContain(encodeURIComponent("React tutorial"));
  });

  it("getPageText / extractLinks / screenshot READ_ONLY", async () => {
    const svc = new MockBrowserService("./data/browser");
    await svc.openEdge("alex");
    await svc.navigate("alex", "https://example.com");
    expect(await svc.getPageText("alex")).toContain("example.com");
    expect(await svc.getPageTitle("alex")).toBeDefined();
    expect((await svc.extractLinks("alex")).length).toBeGreaterThan(0);
    expect((await svc.takeScreenshot("alex")).length).toBeGreaterThan(0);
  });

  it("closeEdge isolates — closing alex doesn't affect sam", async () => {
    const svc = new MockBrowserService("./data/browser");
    await svc.openEdge("alex");
    await svc.openEdge("sam");
    await svc.closeEdge("alex");
    expect(svc.isOpen("alex")).toBe(false);
    expect(svc.isOpen("sam")).toBe(true);
  });

  it("browser tools are LOW/MEDIUM/READ_ONLY and validate", async () => {
    const svc = new MockBrowserService("./data/browser");
    const tools = createBrowserTools(svc);
    expect(tools["open_browser"]!.riskLevel).toBe("LOW");
    expect(tools["get_page_text"]!.riskLevel).toBe("READ_ONLY");
    expect(tools["click"]!.riskLevel).toBe("MEDIUM");

    // Require active user
    expect(await tools["open_browser"]!.execute({}, { userId: null })).toMatchObject({ success: false, error: { code: "NO_ACTIVE_USER" } });
  });

  it("playYouTube, togglePlayPause, setYouTubeVolume and getBrowserName", async () => {
    const svc = new MockBrowserService("./data/browser");
    expect(svc.getBrowserName()).toBe("MockBrowser");

    const info = await svc.playYouTube("alex", "Ojitos Lindos");
    expect(info.url).toContain("youtube.com/watch");
    expect(info.url).toContain("Ojitos%20Lindos");

    // Returns whether it is playing afterwards
    expect(await svc.togglePlayPauseYouTube("alex", false)).toBe(false);
    expect(await svc.togglePlayPauseYouTube("alex", true)).toBe(true);
    await expect(svc.togglePlayPauseYouTube("sam", false)).rejects.toThrow(/NO_VIDEO/);

    expect(await svc.setYouTubeVolume("alex", 75)).toBe(true);
    expect(await svc.setYouTubeVolume("sam", 75)).toBe(false);
  });
});
