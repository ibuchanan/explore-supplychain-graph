import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.deployed.test.ts"],
    silent: "passed-only",
  },
});
