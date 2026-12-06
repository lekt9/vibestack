import { defineConfig } from "vitest/config";

export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/drivers/**"],
    environment: "node",
    passWithNoTests: false,
  },
});
