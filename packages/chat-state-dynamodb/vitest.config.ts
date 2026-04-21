import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["test/**/*.ts"],
    },
    environment: "node",
    globals: true,
  },
});
