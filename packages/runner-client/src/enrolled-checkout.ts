import {
  type CallResult,
  type OpenResult,
  operationOutcome,
  applied,
} from "@dispatch/runner-protocol/contract";
import {
  isCheckoutObservation,
  projectRepositoryUrl,
} from "@dispatch/runner-protocol";
import {
  RunnerCallError,
  sessionFromWire,
  pathFromWire,
  sessionToWire,
  type Runner,
  type CallName,
  type CallOptions,
  type OpenName,
  type Req,
  type Res,
  type RunnerDescription,
  type CallerChannel,
} from "@dispatch/runner-protocol/contract";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { withSessionFiles, type SessionFileSource } from "./session-files.js";
import type { CheckoutSession } from "./local-checkout.js";

/** Authenticated connection operations supplied by the controller; no controller policy is imported. */
export type EnrolledCheckoutTransport = {
  connectionEpoch(runnerId: string): number | undefined;
  lastConnectionEpoch?(runnerId: string): number | undefined;
  onConnectionChange?(listener: (runnerId: string) => void): () => void;
  call<K extends CallName>(
    id: string,
    op: K,
    input: Req<K>,
    options?: CallOptions<K>,
    epoch?: number
  ): Promise<CallResult<K>>;
  open<K extends OpenName>(
    id: string,
    op: K,
    input: Req<K>,
    signal?: AbortSignal
  ): Promise<OpenResult<K>>;
  getFile(
    runnerId: string,
    session: string,
    path: string,
    signal?: AbortSignal
  ): Promise<Buffer>;
  putFile(
    runnerId: string,
    session: string,
    name: string,
    source: SessionFileSource
  ): Promise<string>;
};

export function createEnrolledCheckoutRunner(
  service: EnrolledCheckoutTransport | undefined,
  runnerId: string,
  agent: CheckoutSession | undefined,
  describe: () => RunnerDescription
): Runner {
  /**
   * The connection this adapter's first observe or release went to. A
   * release is only sent on it: a runner that reconnected after the
   * observation is not released against.
   */
  let archiveEpoch: number | undefined;
  const runner: Runner = {
    describe,
    connection: {
      get state() {
        return service?.connectionEpoch?.(runnerId) === undefined
          ? "unavailable"
          : "ready";
      },
      get epoch() {
        return (
          service?.connectionEpoch?.(runnerId) ??
          service?.lastConnectionEpoch?.(runnerId) ??
          0
        );
      },
      onChange(listener) {
        return (
          service?.onConnectionChange?.((id) => {
            if (id === runnerId) listener(this.state);
          }) ?? (() => {})
        );
      },
    },
    async call<K extends CallName>(
      op: K,
      input: Req<K>,
      options?: CallOptions<K>
    ): Promise<CallResult<K>> {
      if (op === "runner.describe") return describe() as CallResult<K>;
      if (!service)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
      const targeted = "target" in input ? input.target : input;
      if (
        targeted &&
        typeof targeted === "object" &&
        "session" in targeted &&
        (!agent || targeted.session !== sessionFromWire(agent.id))
      )
        throw new RunnerCallError({
          code: "invalid",
          message: "Invalid checkout binding.",
        });
      if (
        (op === "checkout.list" ||
          op === "checkout.read" ||
          op === "checkout.access") &&
        targeted &&
        typeof targeted === "object" &&
        "session" in targeted &&
        "checkout" in targeted &&
        targeted.checkout === "icon"
      ) {
        // Enrolled bindings already scope the icon checkout. Keep that session
        // context and the existing launch selector for older enrolled peers.
        input = {
          ...input,
          target: { ...targeted, checkout: "launch" },
        } as Req<K>;
      }
      if (
        (op === "checkout.defaultFiles" || op === "git.branches") &&
        targeted &&
        typeof targeted === "object" &&
        "repository" in targeted &&
        typeof targeted.repository === "string"
      ) {
        try {
          input = {
            ...input,
            target: { repository: projectRepositoryUrl(targeted.repository) },
          };
        } catch {
          throw new RunnerCallError({
            code: "invalid",
            message: "Not a runner repository URL.",
          });
        }
      }
      if (
        op === "workspace.observe" ||
        op === "workspace.release" ||
        op === "session.retire"
      )
        archiveEpoch ??= service.connectionEpoch(runnerId);
      const value = await service.call(
        runnerId,
        op,
        input,
        options,
        op === "workspace.observe" ||
          op === "workspace.release" ||
          op === "session.retire"
          ? archiveEpoch
          : undefined
      );
      if (op === "workspace.observe" && !isCheckoutObservation(value))
        throw new RunnerCallError({
          code: "failed",
          message: "Invalid checkout observation from the runner.",
          details: { status: 502 },
        });
      return value;
    },
    async open<K extends OpenName>(
      op: K,
      input: Req<K>,
      options?: CallOptions<K>
    ) {
      if (!service)
        throw new RunnerCallError({
          code: "unavailable",
          message: "The session runner is unavailable.",
        });
      return service.open(runnerId, op, input, options?.signal);
    },
  };
  if (!service) return runner;
  return withSessionFiles(runner, agent?.id, {
    copyReferences: true,
    scope: service,
    namespace: runnerId,
    async upload(input, file, digest) {
      return {
        path: pathFromWire(
          await service.putFile(
            runnerId,
            sessionToWire(input.session),
            input.name,
            await file.source(digest)
          )
        ),
      };
    },
    async download(input, signal) {
      const bytes = await service.getFile(
        runnerId,
        sessionToWire(input.session),
        input.path,
        signal
      );
      return {
        bytes,
        name: posix.basename(input.path),
        digest: createHash("sha256").update(bytes).digest("hex"),
      };
    },
  });
}
