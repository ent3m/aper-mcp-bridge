import { defineConfig } from "vite-plus";

export default defineConfig({
  lint: {
    plugins: ["typescript", "oxc"],
    options: { typeAware: true, typeCheck: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
  },
  pack: {
    entry: ["src/cli.ts", "src/process-guard.ts"],
    format: "esm",
    platform: "node",
    fixedExtension: false,
    target: "node22",
    minify: false,
    dts: false,
  },
  test: {
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    // Most tests start real processes, several at a time, which takes seconds on a busy machine.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
