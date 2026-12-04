/**
 * The product embedding this runner process, as every part of the runner
 * reads it. The entry passes it once (`use-embedding.ts`); until then it is
 * the distribution's own (`distribution.ts`).
 */
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import type { RunnerEmbedding } from "@dispatch/runner-protocol/embedding";

export type {
  PluginDescriptor,
  RunnerEmbedding,
} from "@dispatch/runner-protocol/embedding";

let current: RunnerEmbedding = EMBEDDING;

/** Set by `useRunnerEmbedding`, which also applies the embedding's scrub. */
export function setRunnerEmbedding(embedding: RunnerEmbedding): void {
  current = embedding;
}

export function runnerEmbedding(): RunnerEmbedding {
  return current;
}

/** The profile files as people read them, for hints and log messages. */
export function profileFilesLabel(): string {
  return current.profileFiles
    .map((file) => file.replace(/^\$HOME\//, "~/"))
    .join(", ");
}
