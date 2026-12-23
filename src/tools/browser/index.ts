export * from "./types.js";
export * from "./mock.js";
export * from "./playwright.js";
export { BrowserError, browserToolError, friendlyBrowserMessage } from "./errors.js";

import type { AppConfig } from "../../config/index.js";
import type { BrowserAutomationService } from "./types.js";
import type { Allowlist } from "../../security/allowlist.js";
import { PlaywrightBrowserService } from "./playwright.js";

/** Real browser. The mock is only for tests: it is never used as a silent replacement. */
export function createBrowserService(config: AppConfig, options: { allowlist?: Allowlist } = {}): BrowserAutomationService {
  return new PlaywrightBrowserService({
    profileBase: config.browser.profileBase,
    // §26: el perfil personal solo se usa si se habilita explícitamente (EV_ALLOW_PERSONAL_BROWSER=true)
    allowPersonal: config.browser.allowPersonalBrowser,
    geminiAccounts: config.geminiAccounts,
    allowlist: options.allowlist,
  });
}
