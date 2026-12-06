/** Ordinary tests use core handlers in this process. OS ownership lives in test:native. */
export { startInProcessRunner as startTestLocalRunner } from "./inprocess-runner.js";
import type { startInProcessRunner } from "./inprocess-runner.js";
export type TestLocalRunner = ReturnType<typeof startInProcessRunner>;
