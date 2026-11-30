import { defineConfig } from "vitest/config";
import os from "node:os";
import path from "node:path";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    env: { PATCHPILOT_DATA_DIR: path.join(os.tmpdir(), `patchpilot-test-${process.pid}`), PATCHPILOT_SECRET: "test-secret" },
  },
});
