import { startEngine } from "./bootstrap/engine.js";
import { ALREADY_OPEN, lockDataFolder } from "./bootstrap/instanceLock.js";
import { loadConfig } from "./config/index.js";
import { createLogger, redactSecrets } from "./logging/index.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ debugEnabled: config.debugLogging, prefix: "EV" });
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled rejection", { error: (reason instanceof Error ? reason.message : String(reason)).slice(0, 200) });
  });
  if (!(await lockDataFolder(config.memory.basePath))) {
    console.log("[EV] EV ya está abierto en otra ventana. No hace falta iniciarlo de nuevo.");
    process.exit(ALREADY_OPEN);
  }
  logger.info("EV starting", { llm: config.llm.provider, language: config.language });
  await startEngine(config, logger);
}

main().catch((e: unknown) => {
  const reason = redactSecrets(e instanceof Error ? e.message : String(e)).replace(/^[A-Z_]+: /, "");
  console.error(`[EV] No pude iniciar: ${reason}`);
  process.exit(1);
});
