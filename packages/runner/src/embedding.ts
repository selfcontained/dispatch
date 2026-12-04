/**
 * The product embedding this runner process. Its entry passes the embedding
 * once (`useRunnerEmbedding`); every part of the runner reads it here.
 * Until then it is the distribution's own (`distribution.ts`).
 */
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import type { RunnerEmbedding } from "@dispatch/runner-protocol/embedding";
import { configureChildEnvironment } from "./workload/shared/process/child-environment.js";

export type {
  PluginDescriptor,
  RunnerEmbedding,
} from "@dispatch/runner-protocol/embedding";

let current: RunnerEmbedding = EMBEDDING;

export function useRunnerEmbedding(embedding: RunnerEmbedding): void {
  current = embedding;
  configureChildEnvironment(embedding.scrubEnv);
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
