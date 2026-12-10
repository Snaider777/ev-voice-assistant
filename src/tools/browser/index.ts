export * from "./types.js";
export * from "./mock.js";
export * from "./playwright.js";

import type { AppConfig } from "../../config/index.js";
import type { BrowserAutomationService } from "./types.js";
import { MockBrowserService } from "./mock.js";
import { PlaywrightBrowserService } from "./playwright.js";

export function createBrowserService(config: AppConfig): BrowserAutomationService {
  try {
    return new PlaywrightBrowserService({
      profileBase: config.browser.profileBase,
      // §26: el perfil personal solo se usa si se habilita explícitamente (EV_ALLOW_PERSONAL_BROWSER=true)
      allowPersonal: config.browser?.allowPersonalBrowser ?? false,
      geminiAccounts: config.geminiAccounts,
    });
  } catch {
    return new MockBrowserService(config.browser.profileBase);
  }
}
