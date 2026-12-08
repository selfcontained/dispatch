import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    include: [
      "test/runner-tunnel-handshake.test.ts",
      "test/runner-port.test.ts",
      "test/reference-tunnel.test.ts",
    ],
    maxWorkers: 1,
  },
});
