import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["test/runner-tunnel-adapter.test.ts"], maxWorkers: 1 },
});
