import { setRunnerEmbedding, type RunnerEmbedding } from "./embedding.js";
import { configureChildEnvironment } from "./workload/shared/process/child-environment.js";

/** The runner process's one entry for its embedding, before any mode runs. */
export function useRunnerEmbedding(embedding: RunnerEmbedding): void {
  setRunnerEmbedding(embedding);
  configureChildEnvironment(embedding.scrubEnv);
}
