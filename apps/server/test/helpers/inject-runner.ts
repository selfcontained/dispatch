/** Typed runner observations for app policy tests; enrollment/wire proofs live in the runner family. */
import { json } from "node:stream/consumers";
import type { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { expect } from "vitest";
import {
  RUNNER_WIRE_VERSION,
  isCheckoutReadName,
  type CheckoutReadName,
} from "@dispatch/runner-protocol";
import {
  operationOutcome,
  operations,
  runnerIdFromWire,
  RunnerCallError,
  type CallName,
  type Req,
  type Res,
  type CallOptions,
} from "@dispatch/runner-protocol/contract";
import type { EnrolledFixture } from "./runner-host-public.js";
type FixtureContext = {
  signal?: AbortSignal;
  emit(event: unknown): void;
  sendFile?(source: Readable): Promise<string>;
};
export type EnrolledRunnerOptions = {
  calls: Partial<{
    [K in CallName]: (
      input: Req<K>,
      context: FixtureContext
    ) => Res<K> | Promise<Res<K>>;
  }>;
  checkoutRead?(
    op: CheckoutReadName,
    input: Req<CheckoutReadName>,
    signal: AbortSignal
  ): Promise<Readable>;
};
export function createInjectedRunner(options: EnrolledRunnerOptions) {
  let id: string | undefined;
  const context = (signal?: AbortSignal): FixtureContext => ({
    signal,
    emit() {},
    async sendFile(source) {
      const chunks: Buffer[] = [];
      for await (const chunk of source) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString("base64");
    },
  });
  const remote = {
    available: (selected: string) => selected === id,
    permitsAgentMcp: (selected: string) => selected === id,
    originFor: (selected: string) =>
      selected === id ? "https://runner.fixture.invalid" : undefined,
    connectionEpoch: (selected: string) => (selected === id ? 1 : undefined),
    lastConnectionEpoch: (selected: string) =>
      selected === id ? 1 : undefined,
    onConnectionChange: () => () => {},
    runnerDescriptions: () =>
      id
        ? [
            {
              runnerId: runnerIdFromWire(id),
              displayName: "Inject test runner",
              build: { version: "1.0" },
              protocol: RUNNER_WIRE_VERSION,
              engines: [],
              capabilities: { sessionEvents: { version: 1, adapters: {} } },
            },
          ]
        : [],
    async list() {
      return id
        ? [
            {
              id,
              name: "Inject test runner",
              status: "online",
              engineManagement: true,
            },
          ]
        : [];
    },
    async call<K extends CallName>(
      selected: string,
      op: K,
      input: Req<K>,
      opts?: CallOptions<K>
    ) {
      if (selected !== id)
        throw new RunnerCallError({
          code: "unavailable",
          message: "Unknown fixture runner",
        });
      const checked = (value: unknown): Res<K> => {
        if (!operations[op].response.check(value))
          throw new Error(`Invalid typed fixture response for ${op}`);
        return value as Res<K>;
      };
      if (!operations[op].request.check(input))
        throw new Error(`Invalid typed fixture request for ${op}`);
      return operationOutcome(op, async () => {
        if (op === "engine.list") return checked({ entries: [] });
        if (op === "runner.health")
          return checked({
            version: "1.0",
            sessions: 0,
            working: 0,
            cpuPercent: 0,
            memoryUsed: 0,
            memoryTotal: 1,
          });
        const handler = options.calls[op];
        if (handler)
          return checked(await handler(input, context(opts?.signal)));
        if (isCheckoutReadName(op) && options.checkoutRead) {
          const reply = (await json(
            await options.checkoutRead(
              op,
              input as Req<CheckoutReadName>,
              opts?.signal ?? new AbortController().signal
            )
          )) as { data?: Res<K>; error?: string };
          if (reply.error)
            throw new RunnerCallError({ code: "failed", message: reply.error });
          return checked(reply.data);
        }
        throw new RunnerCallError({
          code: "unsupported",
          message: `Unexpected fixture operation: ${op}`,
        });
      });
    },
    async getFile(
      selected: string,
      session: string,
      file: string,
      signal?: AbortSignal
    ) {
      if (selected !== id || !options.calls["files.get"])
        throw new Error("Unexpected fixture file read");
      const { sessionFromWire } =
        await import("@dispatch/runner-protocol/contract");
      const reply = await options.calls["files.get"](
        { session: sessionFromWire(session), path: file },
        context(signal)
      );
      return Buffer.from(reply.blob, "base64");
    },
    async openStream() {
      throw new Error("No session host in this app fixture");
    },
  } as unknown as EnrolledFixture;
  return {
    remote,
    async register(app: FastifyInstance, cookie: string, pool: Pool) {
      const registration = await app.inject({
        method: "POST",
        url: "/api/v1/runners",
        headers: { cookie },
        payload: { name: "Inject test runner" },
      });
      expect(registration.statusCode).toBe(201);
      id = registration.json<{ id: string }>().id;
      expect(id).toBeTypeOf("string");
      const { loadRunnerDirectory } = await import("../../src/runners/host.js");
      await loadRunnerDirectory(pool);
      return {
        id: id!,
        close: async () => {
          id = undefined;
        },
      };
    },
  };
}
