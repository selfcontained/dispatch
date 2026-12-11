// Relative, not the package: plain-Node scripts load this before any install.
import { DISTRIBUTION_SCRUB_ENV } from "../../../../runner-protocol/src/distribution-base.js";

/** A process-ownership marker variable, which children must inherit. */
export const OWNED_MARKER_KEY = /^RUNNER_OWNED_[a-f0-9]{32}$/;

/** The runner's own channels and test overrides, never a child's. */
const RUNNER_KEYS = new Set([
  "RUNNER_LOCAL_LAUNCH",
  "RUNNER_HOST_COMMAND",
  "RUNNER_UPDATE_TEST_ROOT",
  "RUNNER_UPDATE_TEST_HOST",
]);

/** @type {{ prefixes: string[]; keys: string[] }} */
let scrub = DISTRIBUTION_SCRUB_ENV;

/**
 * Replace the embedding's scrub list for this process. The runner's entry
 * calls it once, before it spawns anything.
 * @param {{ prefixes: string[]; keys: string[] }} next
 */
export function configureChildEnvironment(next) {
  scrub = next;
}

/**
 * Filter inherited controller configuration and secrets before spawning a
 * child. Callers add values they explicitly own after filtering.
 * @param {NodeJS.ProcessEnv} [base]
 * @returns {NodeJS.ProcessEnv}
 */
export function childProcessEnv(base = process.env) {
  const keys = new Set(scrub.keys);
  return Object.fromEntries(
    Object.entries(base).filter(
      ([key, value]) =>
        value !== undefined &&
        (OWNED_MARKER_KEY.test(key) ||
          (!keys.has(key) &&
            !RUNNER_KEYS.has(key) &&
            !scrub.prefixes.some((prefix) => key.startsWith(prefix))))
    )
  );
}
