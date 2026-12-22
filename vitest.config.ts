import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "lcov"],
      // Floors sit a little under the current numbers (90.8 / 93.9 / 94.9 / 90.8),
      // so they catch a regression without failing every time a branch moves.
      thresholds: {
        statements: 90,
        branches: 92,
        functions: 93,
        lines: 90,
      },
    },
  },
});
