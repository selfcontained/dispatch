import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: ["scripts/test-support/runner-tunnel/runner-port.test.ts"],
    maxWorkers: 1,
  },
});
