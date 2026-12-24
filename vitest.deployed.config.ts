import { defineConfig } from "vitest/config";
import { deployedRunRecorder } from "./test/deployed/run-record";

export default defineConfig({
  test: {
    include: ["test/**/*.deployed.test.ts"],
    setupFiles: ["test/deployed/setup.ts"],
    reporters: ["default", deployedRunRecorder],
    silent: "passed-only",
  },
});
