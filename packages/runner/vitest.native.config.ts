import { configDefaults, defineConfig } from "vitest/config";
import base from "./vitest.config";

// Native boundary witnesses are release-only and never run concurrently.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ["test/**/*.native.test.ts"],
    exclude: configDefaults.exclude,
    maxWorkers: 1,
    fileParallelism: false,
  },
});
