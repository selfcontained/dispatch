import { observeArchiveCheckout as observe } from "../../src/agents/archive-checkout.js";
import {
  runnerDirectory,
  type RunnerDirectoryPorts,
} from "../../../../packages/runner-host/src/runners/directory.js";
export * from "../../src/agents/archive-checkout.js";
export function observeArchiveCheckout(
  pool: Parameters<typeof observe>[0],
  agent: Parameters<typeof observe>[1],
  remote?: RunnerDirectoryPorts["remote"],
  child?: RunnerDirectoryPorts["child"]
) {
  return observe(pool, agent, runnerDirectory({ remote, child }));
}
