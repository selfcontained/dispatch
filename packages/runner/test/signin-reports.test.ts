import { createCheckoutWorkload } from "../src/workload/agents/checkout-worker.js";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { signInReportHandlers } from "../src/core/signin-reports.js";
import { engineHandlers } from "../src/core/engines.js";
import { enrolledEngineCalls } from "../src/workload/agents/remote/machine-operations.js";
import {
  EngineRunnerExecutor,
  EngineWorkload,
} from "../src/workload/agents/remote/engine-runner-executor.js";
import type { RunnerSignInEvent } from "@dispatch/runner-protocol/contract";
import type { Duplex } from "node:stream";

function messages(channel: Duplex): RunnerSignInEvent[] {
  const bytes: unknown = channel.read();
  return Buffer.isBuffer(bytes)
    ? bytes
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
}
it.each(["built-in", "remote"] as const)(
  "%s emits start-call events and persistent terminal reports without status polling",
  async (kind) => {
    const source =
      kind === "built-in"
        ? new EngineWorkload({
            installations: async () => [],
            logins: { resolveBin: async () => null },
          })
        : new EngineRunnerExecutor({
            uid: 0,
            gid: 0,
            env: { HOME: "/tmp/signin-no-process", PATH: "" },
            engines: { claude: { bin: null } },
          });
    const calls =
      source instanceof EngineWorkload
        ? engineHandlers({
            engines: source,
            workload: createCheckoutWorkload({
              executeCommand: async () => {
                throw new Error("No checkout process");
              },
            }),
          })
        : enrolledEngineCalls(source);
    const context = { emit: vi.fn(), receiveBlob: async () => {} };
    const { channel } = await signInReportHandlers(source)[
      "runner.signin.watch"
    ]!({}, context);
    expect(messages(channel)).toEqual([]);
    channel.write('{"type":"subscribe"}\n');
    try {
      const response = await calls["engine.login.start"]!(
        { engine: "claude", requestId: "one", restart: false },
        context
      );
      expect(response.status).toBe("failed");
      expect(context.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "login_update",
          login: expect.objectContaining({ status: "starting" }),
        })
      );
      expect(
        messages(channel).map(
          (event) => event.type === "login_update" && event.login.status
        )
      ).toEqual(["starting", "failed"]);
      const replay = await signInReportHandlers(source)["runner.signin.watch"]!(
        {},
        context
      );
      replay.channel.write('{"type":"subscribe"}\n');
      expect(messages(replay.channel)).toEqual([
        { type: "login_update", login: response },
      ]);
      replay.channel.destroy();
    } finally {
      const closed = once(channel, "close");
      channel.destroy();
      await closed;
      source.close();
    }
  }
);
it("replays GitHub device state only after subscription and detaches on close", async () => {
  let emit:
    | ((
        event: Extract<RunnerSignInEvent, { type: "github_login_update" }>
      ) => void)
    | undefined;
  const off = vi.fn();
  const event = {
    type: "github_login_update",
    phase: "waiting",
    account: {
      status: "pending",
      code: "ABCD-1234",
      verificationUrl: "https://github.com/login/device",
    },
  } as const;
  const { channel } = await signInReportHandlers(undefined, {
    onLoginUpdate(listener) {
      emit = listener;
      listener(event);
      return off;
    },
  })["runner.signin.watch"]!({}, { emit() {}, receiveBlob: async () => {} });
  expect(emit).toBeUndefined();
  channel.write('{"type":"subscribe"}\n');
  expect(messages(channel)).toEqual([event]);
  emit!({
    type: "github_login_update",
    phase: "succeeded",
    account: { status: "signed-in", login: "octocat" },
  });
  expect(messages(channel)).toEqual([
    {
      type: "github_login_update",
      phase: "succeeded",
      account: { status: "signed-in", login: "octocat" },
    },
  ]);
  const closed = once(channel, "close");
  channel.destroy();
  await closed;
  expect(off).toHaveBeenCalledOnce();
});
