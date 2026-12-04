import { EMBEDDING } from "@dispatch/runner-protocol/distribution";

/** A process-ownership marker variable, which children must inherit. */
export const OWNED_MARKER_KEY = /^DISPATCH_OWNED_[a-f0-9]{32}$/;

/** @type {{ prefixes: string[]; keys: string[] }} */
let scrub = EMBEDDING.scrubEnv;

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
            !scrub.prefixes.some((prefix) => key.startsWith(prefix))))
    )
  );
}
