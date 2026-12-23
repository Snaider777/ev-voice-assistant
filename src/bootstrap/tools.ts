import path from "node:path";
import { resolveTimeZone, type AppConfig } from "../config/index.js";
import type { Logger } from "../logging/index.js";
import type { LLMProvider } from "../providers/llm/types.js";
import { createSearchProvider } from "../providers/search/index.js";
import { Allowlist } from "../security/allowlist.js";
import { createAntigravityTools } from "../tools/antigravity/tools.js";
import { createBrowserService } from "../tools/browser/index.js";
import { BrowserTaskService, createBrowserTaskTools } from "../tools/browser/tasks.js";
import { createBrowserTools } from "../tools/browser/tools.js";
import type { BrowserAutomationService } from "../tools/browser/types.js";
import { createGetTimeTool, createGetUserInfoTool } from "../tools/builtins.js";
import { createRecycleBin } from "../tools/filesystem/recycleBin.js";
import { createFilesystemTools } from "../tools/filesystem/tools.js";
import { createWindowsIndexSearcher } from "../tools/filesystem/windowsIndex.js";
import { createGitTools } from "../tools/git/tools.js";
import { createMessagingTools } from "../tools/messaging/index.js";
import { MessagingStore } from "../tools/messaging/store.js";
import { createProductivityTools, NoteStore, ReminderStore } from "../tools/productivity/index.js";
import { ToolRegistry } from "../tools/registry.js";
import { createDefaultSystemState, createSystemTools, type SystemState } from "../tools/system/tools.js";
import type { EVTool } from "../tools/types.js";
import { createWeatherTool } from "../tools/weather/index.js";
import { WebFetcher } from "../tools/web/fetcher.js";
import { createReadWebpageTool, createWebResearchTool, createWebSearchTool } from "../tools/web/index.js";
import { WebResearchService } from "../tools/web/research.js";
import { createLLMSummarizer } from "../tools/web/summarize.js";

export interface ToolServices {
  tools: ToolRegistry;
  allowlist: Allowlist;
  browser: BrowserAutomationService;
  webResearch: WebResearchService;
  messagingStore: MessagingStore;
  systemState: SystemState;
  reminders: ReminderStore;
  notes: NoteStore;
}

/** Notes and reminders live next to the memory folder: data/productivity/<user>/. */
export function productivityDir(config: Pick<AppConfig, "memory">): string {
  return path.join(path.dirname(path.resolve(config.memory.basePath)), "productivity");
}

/** Creates every tool. Nothing here opens a browser, starts a program or uses the network by itself. */
export function createToolServices(config: AppConfig, logger: Logger, llm: LLMProvider, getActiveUserId: () => string | null): ToolServices {
  const timeZone = resolveTimeZone(config);
  const allowlist = new Allowlist({ privatePaths: [config.memory.basePath, productivityDir(config)] });
  const fetcher = new WebFetcher();
  const webResearch = new WebResearchService({
    searchProvider: createSearchProvider(config),
    fetcher,
    logger,
    // The mock model would "summarize" with a fixed sentence
    ...(config.llm.provider === "mock" ? {} : { summarize: createLLMSummarizer(llm) }),
  });
  const browser = createBrowserService(config, { allowlist });
  const messagingStore = new MessagingStore();
  const systemState = createDefaultSystemState();
  const dir = productivityDir(config);
  const reminders = new ReminderStore(dir);
  const notes = new NoteStore(dir);

  const tools = new ToolRegistry();
  const single = [
    createGetTimeTool({ locale: config.locale, timeZone: config.timeZone }),
    createGetUserInfoTool(getActiveUserId),
    createWebSearchTool(webResearch),
    createReadWebpageTool(fetcher),
    createWebResearchTool(webResearch),
    createWeatherTool({ defaultPlace: config.weather.defaultPlace.trim() || undefined }),
  ] as unknown as EVTool[];
  const groups = [
    createBrowserTools(browser, getActiveUserId, { allowlist }),
    createBrowserTaskTools(new BrowserTaskService({ browser, research: webResearch, logger })),
    createMessagingTools(messagingStore, browser, getActiveUserId),
    createFilesystemTools(allowlist, { windowsIndex: createWindowsIndexSearcher(), recycleBin: createRecycleBin() }),
    createGitTools(allowlist, { projectRoots: config.antigravity.projectRoots }),
    createAntigravityTools(allowlist, { projectRoots: config.antigravity.projectRoots }),
    createSystemTools(allowlist, systemState),
    createProductivityTools({ reminders, notes, timeZone }),
  ];
  for (const tool of [...single, ...groups.flatMap((g) => Object.values(g))]) tools.register(tool);

  return { tools, allowlist, browser, webResearch, messagingStore, systemState, reminders, notes };
}
