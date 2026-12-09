import {
  applied,
  displayPath,
  pathFromWire,
  sessionFromWire,
  RunnerCallError,
} from "@dispatch/runner-protocol/contract";
import { MAX_CHECKOUT_COMMAND_FILE_BYTES } from "@dispatch/runner-protocol";
import { checkoutRunners } from "../runners/host.js";

import type { FastifyBaseLogger } from "fastify";

import {
  requestCheckoutCommand,
  type CheckoutCommandRunners,
} from "./checkout-commands.js";
import {
  parseRepoHooks,
  parseRepoToolFile,
  REPO_TOOL_MANIFEST_PATH,
} from "../shared/mcp/repo-tools.js";

import { LifecycleSuperseded } from "./errors.js";
import type { AgentRecord, ArchivePhase } from "./types.js";

export type LifecycleHookName = "stop" | "archive";

type WhileFenced = <T>(request: () => Promise<T>) => Promise<T>;
const requestNow: WhileFenced = (request) => request();

/** Preview and execution share main's order and retained-worktree fallback. */
export async function* resolveArchiveHooks(
  agent: AgentRecord,
  runners: CheckoutCommandRunners,
  whileFenced: WhileFenced = requestNow,
  launchComplete = false
) {
  const { directory, placement } = checkoutRunners(runners, agent);
  const runner = directory.for(placement);
  const observation = await whileFenced(() =>
    runner.call("workspace.observe", {
      session: sessionFromWire(agent.id),
      policy: "ownership",
    })
  );
  if (observation.ownership === "borrowed" || observation.ownership === "none")
    return;
  const launch = agent.worktreePath ?? agent.cwd;
  async function read(
    row: AgentRecord,
    checkout: "launch" | "moved",
    legacyLaunchRoot?: string
  ) {
    const { directory, placement } = checkoutRunners(runners, row);
    const executor = directory.for(placement);
    // Older worktrees can retain their original launch folder's hook. Send
    // that recorded folder to the runner; session targets keep the bound
    // checkout and cannot be redirected by changing controller metadata.
    const target = legacyLaunchRoot
      ? { path: pathFromWire(legacyLaunchRoot) }
      : { session: sessionFromWire(row.id), checkout };
    const file = await whileFenced(() =>
      executor
        .call("checkout.read", {
          target: legacyLaunchRoot
            ? { path: pathFromWire(legacyLaunchRoot) }
            : {
                session: sessionFromWire(row.id),
                checkout: checkout === "launch" ? "owned" : "moved",
              },
          path: REPO_TOOL_MANIFEST_PATH,
          mode: "native",
          encoding: "utf8",
          maxBytes: MAX_CHECKOUT_COMMAND_FILE_BYTES,
          bindRoot: true,
        })
        .catch((error) => {
          // Main treats filesystem errors as an absent manifest. Propagate runner
          // and lifecycle failures, and parse hook definitions outside the catch.
          if (
            error instanceof RunnerCallError &&
            error.code === "failed" &&
            error.details &&
            typeof error.details === "object" &&
            "source" in error.details &&
            error.details.source === "bound-file-read"
          )
            return null;
          throw error;
        })
    );
    const hook = file && parseRepoHooks(parseRepoToolFile(file.data)).archive;
    if (!file || !hook) return null;
    if (!file.rootIdentity || !file.root)
      throw new Error("Archive manifest read omitted its checkout identity.");
    return {
      executor,
      target,
      root: file.root,
      checkout,
      identity: file.rootIdentity,
      hook,
    };
  }
  const first = launchComplete ? null : await read(agent, "launch");
  if (first) yield first;
  else if (
    !launchComplete &&
    agent.worktreePath &&
    agent.launchCwd &&
    agent.launchCwd !== launch &&
    agent.launchCwd !== agent.workspacePath
  ) {
    const root = agent.launchCwd;
    const fallback = await read(agent, "launch", root);
    if (fallback) yield fallback;
  }
  if (
    agent.workspacePath &&
    agent.workspacePath !== launch &&
    (!first || agent.workspacePath !== displayPath(first.root))
  ) {
    const moved = await read(agent, "moved");
    if (moved && moved.root !== first?.root) yield moved;
  }
}

/** Stop is best-effort. Archive propagates failures so callers can record and retry cleanup. */
export async function runLifecycleHook(
  hookName: LifecycleHookName,
  agent: AgentRecord,
  logger: FastifyBaseLogger,
  runners: CheckoutCommandRunners & {
    recordArchivePhase?: (phase: ArchivePhase) => Promise<void>;
    onArchiveHookAttempt?: (info: {
      command: string[];
      cwd: string;
      checkout: "launch" | "moved";
    }) => void;
  },
  whileFenced: WhileFenced = requestNow
): Promise<void> {
  if (hookName === "archive") {
    // On reconciliation a started command with no acknowledgement must never be replayed.
    if (agent.archivePhase === "archive-hook-running")
      throw new RunnerCallError({
        code: "unknown_outcome",
        message: "The archive hook outcome is unknown.",
      });
    if (
      agent.archivePhase === "archive-hooks-complete" ||
      agent.archivePhase === "worktree-check" ||
      agent.archivePhase === "worktree-cleanup" ||
      agent.archivePhase === "finalizing"
    )
      return;
    let recorded: ArchivePhase = agent.archivePhase ?? null;
    for await (const {
      executor,
      target,
      root,
      checkout,
      identity,
      hook,
    } of resolveArchiveHooks(
      agent,
      runners,
      whileFenced,
      recorded === "archive-launch-complete"
    )) {
      logger.info(
        {
          agentId: agent.id,
          hook: hookName,
          command: hook.command,
          repoRoot: displayPath(root),
        },
        "Running lifecycle hook"
      );
      runners.onArchiveHookAttempt?.({
        command: [...hook.command],
        cwd: displayPath(root),
        checkout,
      });
      const [command, ...args] = hook.command;
      await runners.recordArchivePhase?.("archive-hook-running");
      const result = await whileFenced(() =>
        executor
          .call("checkout.exec", {
            target,
            guard: { root, identity },
            argv: hook.command,
            env: { DISPATCH_AGENT_ID: agent.id },
            timeoutMs: 60_000,
            maxOutput: null,
            shell: "direct",
          })
          .then(applied)
      ).catch(async (error) => {
        // Unavailable means the command was never sent. Resume at this selector.
        if (error instanceof RunnerCallError && error.code === "unavailable")
          await runners.recordArchivePhase?.(recorded);
        if (error instanceof RunnerCallError && error.code === "timeout")
          throw new Error(
            `Command timed out (${command} ${args.join(" ")}), timeoutMs=60000`
          );
        throw error;
      });
      if (result.exitCode !== 0)
        throw new Error(
          `Command failed (${command} ${args.join(" ")}), exitCode=${result.exitCode}, stderr=${result.stderr.trim()}`
        );
      recorded =
        checkout === "launch"
          ? "archive-launch-complete"
          : "archive-hooks-complete";
      await runners.recordArchivePhase?.(recorded);
      const output = result.stdout.trim();
      if (output)
        logger.info(
          { agentId: agent.id, repoRoot: displayPath(root), output },
          "Archive hook completed"
        );
    }
    return;
  }
  for (const checkout of ["launch", "moved"] as const) {
    try {
      const target = { checkout, path: REPO_TOOL_MANIFEST_PATH };
      const file = await whileFenced(() =>
        requestCheckoutCommand(runners, agent, { ...target, kind: "read" })
      );
      const hook =
        file && parseRepoHooks(parseRepoToolFile(file.content))[hookName];
      if (!hook) continue;
      logger.info(
        { agentId: agent.id, hook: hookName, checkout },
        "Running lifecycle hook"
      );
      const result = await whileFenced(() =>
        requestCheckoutCommand(runners, agent, {
          ...target,
          kind: "run",
          state: file.state,
          argv: hook.command,
        })
      );
      if (result.exitCode !== 0) {
        logger.warn(
          {
            agentId: agent.id,
            hook: hookName,
            checkout,
            exitCode: result.exitCode,
            stderr: result.stderr,
            truncated: result.truncated,
          },
          "Lifecycle hook exited with non-zero code"
        );
      }
    } catch (err) {
      if (err instanceof LifecycleSuperseded) throw err;
      // The runner is authoritative about whether this session has a move.
      if (
        checkout === "moved" &&
        err instanceof RunnerCallError &&
        err.code === "not_found"
      )
        continue;
      logger.warn(
        { err, agentId: agent.id, hook: hookName, checkout },
        "Runner lifecycle hook failed; continuing shutdown"
      );
    }
  }
}
