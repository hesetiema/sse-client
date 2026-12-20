import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text", "lcov"],
      // Floors sit a little under the current numbers (89.9 / 91.4 / 94.5 / 89.9),
      // so they catch a regression without failing every time a branch moves.
      thresholds: {
        statements: 89,
        branches: 90,
        functions: 93,
        lines: 89,
      },
    },
  },
});
