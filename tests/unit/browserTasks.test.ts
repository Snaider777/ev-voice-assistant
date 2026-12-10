import { describe, it, expect } from "vitest";
import { MockBrowserService } from "../../src/tools/browser/mock.js";
import { MockSearchProvider } from "../../src/providers/search/mock.js";
import { WebFetcher } from "../../src/tools/web/fetcher.js";
import { WebResearchService } from "../../src/tools/web/research.js";
import { BrowserTaskService } from "../../src/tools/browser/tasks.js";
import { createLogger } from "../../src/logging/index.js";

describe("BrowserTaskService FASE 5", () => {
  it("researchAndCompare opens tabs per topic", async () => {
    const browser = new MockBrowserService("./data/browser");
    const search = new MockSearchProvider();
    search.setResults("React", [{ title: "React Docs", url: "https://react.dev", snippet: "React" }]);
    search.setResults("Vue", [{ title: "Vue Docs", url: "https://vuejs.org", snippet: "Vue" }]);
    const logger = createLogger({ debugEnabled: false });
    const research = new WebResearchService({ searchProvider: search, logger, fetcher: new WebFetcher() });
    // stub fetcher to avoid network
    (research as unknown as { fetcher: WebFetcher }).fetcher.fetch = async (url: string) => WebFetcher.mockPage(url, "Title", "Text");
    const svc = new BrowserTaskService({ browser, research, logger });
    const res = await svc.researchAndCompare("alex", ["React", "Vue"]);
    expect(res.success).toBe(true);
    expect(res.sources?.length).toBe(2);
    const tabs = await browser.listTabs("alex");
    expect(tabs.length).toBeGreaterThanOrEqual(2);
  });

  it("shoppingResearch", async () => {
    const browser = new MockBrowserService("./data/browser");
    const search = new MockSearchProvider();
    search.setResults("laptops", [
      { title: "Lenovo", url: "https://lenovo.com/laptop1", snippet: "Lenovo" },
      { title: "Dell", url: "https://dell.com/laptop1", snippet: "Dell" },
    ]);
    const logger = createLogger({ debugEnabled: false });
    const research = new WebResearchService({ searchProvider: search, logger });
    const svc = new BrowserTaskService({ browser, research, logger });
    const res = await svc.shoppingResearch("sam", "laptops Lenovo", 2);
    expect(res.message).toContain("laptops Lenovo");
    expect(res.sources?.length).toBeGreaterThan(0);
  });

  it("openMultipleTabs and navigateAndExtract", async () => {
    const browser = new MockBrowserService("./data/browser");
    const logger = createLogger({ debugEnabled: false });
    const svc = new BrowserTaskService({ browser, logger });
    let res = await svc.openMultipleTabs("alex", ["https://example.com/a", "https://example.com/b"]);
    expect(res.tabs?.length).toBe(3); // blank +2
    res = await svc.navigateAndExtract("alex", "https://example.com/page");
    expect(res.text).toContain("example.com");
  });
});
