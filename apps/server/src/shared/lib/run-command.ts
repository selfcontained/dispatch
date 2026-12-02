import { createCommandRunner } from "@dispatch/runner-utils/shared/lib/run-command";
export type {
  CommandRunner,
  RunCommandResult,
} from "@dispatch/runner-utils/shared/lib/run-command";
export const runCommand = createCommandRunner(false);
