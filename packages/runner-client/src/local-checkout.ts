import {
  RunnerCallError,
  sessionFromWire,
  type Placement,
  type Runner,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { withSessionFiles, localSessionFiles } from "./session-files.js";
export {
  recordedCheckoutDirectory,
  recordedDiffDirectory,
} from "./checkout/paths.js";
export type CheckoutSession = {
  id: string;
  cwd: string;
  worktreePath: string | null;
  workspacePath: string | null;
  placement: Placement;
  worktreeBranch?: string | null;
  gitContext?: {
    worktreePath: string;
    isWorktree: boolean;
    repoRoot?: string;
  } | null;
  launchCwd?: string | null;
  repositorySource?: boolean;
};

/** Only transport and controller metadata are composed here. Work executes on the child. */
export function createLocalCheckoutRunner({
  agent,
  description,
  child,
}: {
  agent: CheckoutSession | undefined;
  description: RunnerDescription;
  child?: Runner;
}): Runner {
  const peer = () => {
    if (!child)
      throw new RunnerCallError({
        code: "unavailable",
        message: "The session runner is unavailable.",
      });
    return child;
  };
  const validate = (input: object) => {
    const target = "target" in input ? input.target : input;
    if (
      target &&
      typeof target === "object" &&
      "session" in target &&
      (!agent || target.session !== sessionFromWire(agent.id))
    )
      throw new RunnerCallError({
        code: "invalid",
        message: "Invalid checkout binding.",
      });
  };
  const runner: Runner = {
    describe: () => description,
    connection: {
      get state() {
        return child?.connection.state ?? "unavailable";
      },
      get epoch() {
        return child?.connection.epoch ?? 0;
      },
      onChange(listener) {
        return child?.connection.onChange(listener) ?? (() => {});
      },
    },
    async call(op, input, options) {
      if (op === "runner.describe") return runner.describe() as never;
      validate(input);
      return peer().call(op, input, { ...options, wait: false } as never);
    },
    async open(op, input, options) {
      validate(input);
      return peer().open(op, input, { ...options, wait: false } as never);
    },
  };
  return withSessionFiles(
    runner,
    agent?.id,
    localSessionFiles({ peer: child })
  );
}
