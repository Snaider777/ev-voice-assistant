import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globals: false,
    environment: "node",
    // Tests never read the personal config/local.json of the machine they run on
    env: { EV_LOCAL_CONFIG: "none" },
    // Some tests touch git, Windows Search and tasklist: give a loaded machine some margin
    testTimeout: 15000,
  },
});
