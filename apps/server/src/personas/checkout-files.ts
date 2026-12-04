import { applied } from "@dispatch/runner-protocol/contract";
/*
 * Persona authoring's view of an agent's checkout: reads, listings and one
 * guarded write, all through the agent's own runner, the same for every
 * agent. The runner decides where the checkout is and writes as its
 * workload; Dispatch only parses.
 */
import { createHash } from "node:crypto";
import {
  RunnerCallError,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import type { AgentManager, AgentRecord } from "../agents/manager.js";
import { sessionRunner, target } from "../agents/checkout-runner.js";
import type { PersonaFiles } from "./authoring.js";

/** A runner adapter that can say it does not serve an operation (a v1 peer without the flag). */
type MaybeServes = Runner & { serves?: (op: "checkout.write") => boolean };

export function sessionPersonaFiles(
  manager: Pick<AgentManager, "inspectCheckout" | "checkoutReadRunners">,
  agent: AgentRecord
): { files: PersonaFiles; writes: boolean } {
  const runner = sessionRunner(
    manager.checkoutReadRunners(),
    agent
  ) as MaybeServes;
  const files: PersonaFiles = {
    async read(path) {
      const file = await runner.call("checkout.read", {
        target: target(agent),
        path,
        encoding: "utf8",
        maxBytes: null,
      });
      if (file === null) return null;
      // The contract digest is SHA-256 of the UTF-8 text; a read path that
      // does not carry it yields the same value computed here. The runner
      // still compares it with the file on disk before it writes.
      return {
        data: file.data,
        digest:
          file.digest ??
          createHash("sha256")
            .update(Buffer.from(file.data, "utf8"))
            .digest("hex"),
      };
    },
    async list(directory) {
      const reply = await manager.inspectCheckout(agent, {
        kind: "listFiles",
        path: directory,
      });
      if (reply.kind !== "listFiles")
        throw new Error("Runner did not return a file list.");
      return reply.names;
    },
    async write(path, data, expectedDigest) {
      try {
        applied(
          await runner.call("checkout.write", {
            target: target(agent),
            path,
            data,
            expectedDigest,
          })
        );
      } catch (error) {
        if (!(error instanceof RunnerCallError) || error.code !== "forbidden")
          throw error;
        const details = error.details;
        if (!details || typeof details !== "object" || Array.isArray(details))
          throw error;
        let message: string;
        switch (details.reason) {
          case "symlink-dir":
            if (typeof details.segment !== "string") throw error;
            message = `Refusing to write through symlinked persona directory: ${details.segment}.`;
            break;
          case "symlink-file":
            message = "Refusing to overwrite a symlinked persona file.";
            break;
          case "outside":
            message =
              "Persona directory must remain inside the current workspace.";
            break;
          default:
            throw error;
        }
        throw new RunnerCallError({ code: error.code, details, message });
      }
    },
  };
  return { files, writes: runner.serves?.("checkout.write") ?? true };
}
