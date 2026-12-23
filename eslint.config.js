import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "data/", "node_modules/", "apps/desktop/node_modules/", "apps/desktop/vendor/", "apps/desktop/assets/"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", ignoreRestSiblings: true }],
      // File names and terminal output are cleaned with control-character ranges on purpose
      "no-control-regex": "off",
      // An empty catch marks a best-effort step, such as closing something already closed
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    // Playwright is loaded at run time, so its pages and locators arrive without types
    files: ["src/tools/browser/**/*.ts", "src/tools/messaging/whatsapp.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["tests/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off", "@typescript-eslint/no-unused-vars": "off" },
  },
  {
    // The desktop window is plain JavaScript; the main process uses CommonJS
    files: ["apps/desktop/**/*.js", "scripts/**/*.mjs"],
    languageOptions: { globals: { window: "readonly", document: "readonly", navigator: "readonly", location: "readonly", localStorage: "readonly", matchMedia: "readonly", requestAnimationFrame: "readonly", cancelAnimationFrame: "readonly", performance: "readonly", setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", console: "readonly", process: "readonly", require: "readonly", module: "writable", __dirname: "readonly", Buffer: "readonly", URL: "readonly", URLSearchParams: "readonly", Response: "readonly", CustomEvent: "readonly", Event: "readonly", EventTarget: "readonly", ResizeObserver: "readonly", HTMLElement: "readonly", Intl: "readonly", queueMicrotask: "readonly", structuredClone: "readonly", getComputedStyle: "readonly", IntersectionObserver: "readonly", Node: "readonly", Element: "readonly", Image: "readonly" } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
