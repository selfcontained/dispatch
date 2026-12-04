/**
 * The server suite runs runner code in process the way Dispatch's runner
 * processes run it: with the distribution's embedding, which every real
 * entry passes to runRunnerMode. The runner itself defaults to neutral.
 */
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { useRunnerEmbedding } from "../../../packages/runner/src/use-embedding.js";

useRunnerEmbedding(EMBEDDING);
