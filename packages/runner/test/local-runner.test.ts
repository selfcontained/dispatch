import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  launchRunner,
  superviseRunner,
  type SupervisorState,
} from "@dispatch/runner-client/launcher";
let dispose: ReturnType<typeof installJsFixtureProcesses>;
beforeEach(() => {
  dispose = installJsFixtureProcesses();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});
const fixture = `process.stdin.on('end',()=>process.exit(0));process.stdin.once('data',data=>{const start=JSON.parse(data);console.log(JSON.stringify({type:'ready',protocol:start.protocol,nonce:start.nonce,build:start.build,socket:'/tmp/scripted-launcher',frozen:false}));});`;
const start = {
  build: { version: "1.0.0", revision: "a".repeat(40) },
  roots: { state: "/fixture", files: "/fixture" },
  config: { runnerId: "local", displayName: "Local", engines: [] },
};
it("refuses a different build before exposing the runner", async () => {
  await expect(
    launchRunner({
      command: [
        process.execPath,
        "-e",
        fixture.replace(
          "build:start.build",
          "build:{version:'1.0.1',revision:'b'.repeat(40)}"
        ),
      ],
      env: {},
      start,
    })
  ).rejects.toMatchObject({ reason: "mismatch" });
});
it("restarts a lost carrier with doubling backoff and closes the final lifeline", async () => {
  const states: SupervisorState[] = [];
  const ready = Promise.withResolvers<void>();
  const supervisor = superviseRunner({
    command: [process.execPath, "-e", fixture],
    env: {},
    start,
    backoff: { initialMs: 200, maxMs: 2000 },
    onState: (state) => {
      states.push(state);
      if (state.state === "ready") ready.resolve();
    },
  });
  try {
    await ready.promise;
    for (const delay of [200, 400]) {
      const last = states.filter((state) => state.state === "ready").at(-1)!;
      if (last.state !== "ready") throw new Error("Missing ready state");
      process.kill(last.runner.pid, "SIGKILL");
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({
        state: "waiting",
        retryInMs: delay,
      });
      await vi.advanceTimersByTimeAsync(delay);
      expect(states.at(-1)?.state).toBe("ready");
    }
    expect(states.filter((state) => state.state === "ready")).toHaveLength(3);
  } finally {
    await supervisor.stop();
  }
  expect(
    dispose
      .children()
      .every((child) => child.exitCode !== null || child.signalCode !== null)
  ).toBe(true);
});
it("closes the launcher lifeline on normal controller replacement", async () => {
  const runner = await launchRunner({
    command: [process.execPath, "-e", fixture],
    env: {},
    start,
  });
  expect(await runner.close(2000)).toEqual({ code: 0, signal: null });
  expect(dispose.children().at(-1)?.stdin.writableEnded).toBe(true);
});
