import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["test/runner-service.native.test.ts"], maxWorkers: 1 },
});
