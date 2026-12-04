/**
 * The product embedding this runner process, as every part of the runner
 * reads it. A product's entry passes its own once (`use-embedding.ts`);
 * until then the runner is neutral and behaves as no product.
 */
import {
  NEUTRAL_EMBEDDING,
  type RunnerEmbedding,
} from "@dispatch/runner-protocol/embedding";

export type {
  PluginDescriptor,
  RunnerEmbedding,
} from "@dispatch/runner-protocol/embedding";

let current: RunnerEmbedding = NEUTRAL_EMBEDDING;

/** Set by `useRunnerEmbedding`, which also applies the embedding's scrub. */
export function setRunnerEmbedding(embedding: RunnerEmbedding): void {
  current = embedding;
}

export function runnerEmbedding(): RunnerEmbedding {
  return current;
}

/** The profile files as people read them, for hints and log messages. */
export function profileFilesLabel(): string {
  return current.profileFiles.length
    ? current.profileFiles
        .map((file) => file.replace(/^\$HOME\//, "~/"))
        .join(", ")
    : "the login shell profile";
}
