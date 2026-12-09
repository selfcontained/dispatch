import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import type { GitHubStatus } from "@dispatch/runner-protocol";
import type { GitHubSignInEvent } from "@dispatch/runner-protocol/contract";
import { GitHubRunnerExecutor } from "../src/workload/agents/remote/github-runner-executor.js";
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());
it.each(["succeeded", "failed", "cancelled"] as const)(
  "pushes starting, device-code, and %s transitions without a status read",
  async (terminal) => {
    const child = new EventEmitter() as ChildProcess;
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => {
      child.emit("close", null);
      return true;
    });
    vi.mocked(spawn).mockReturnValue(child);
    const executor = new GitHubRunnerExecutor(
      { HOME: "/tmp/signin-mock" },
      (bin, args) => ({ bin, args })
    );
    const account = vi
      .spyOn(
        executor as unknown as {
          account(signal: AbortSignal): Promise<GitHubStatus>;
        },
        "account"
      )
      .mockResolvedValueOnce({ status: "signed-out" })
      .mockResolvedValue(
        terminal === "succeeded"
          ? { status: "signed-in", login: "octocat" }
          : { status: "signed-out" }
      );
    const events: GitHubSignInEvent[] = [];
    const off = executor.onLoginUpdate((event) => events.push(event));
    const signal = new AbortController().signal;
    expect(await executor.handle({ type: "login" }, signal)).toEqual({
      status: "pending",
    });
    child.stderr.emit("data", "First copy your one-time code: ABCD-1234\n");
    expect(events.map((event) => event.phase)).toEqual(["starting", "waiting"]);
    expect(events[1]?.account).toMatchObject({
      code: "ABCD-1234",
      verificationUrl: "https://github.com/login/device",
    });
    const finished = executor["login"]!.finished;
    if (terminal === "cancelled")
      await executor.handle({ type: "cancel" }, signal);
    else {
      child.emit("close", terminal === "succeeded" ? 0 : 1);
      await finished;
    }
    expect(events.at(-1)?.phase).toBe(terminal);
    expect(JSON.stringify(events.at(-1))).not.toContain("ABCD-1234");
    const replay: GitHubSignInEvent[] = [];
    const stopReplay = executor.onLoginUpdate((event) => replay.push(event));
    await account.mock.results.at(-1)!.value;
    expect(replay).toEqual([events.at(-1)]);
    expect(account).toHaveBeenCalledTimes(terminal === "failed" ? 1 : 3);
    if (terminal === "succeeded") {
      const changedAccount = Promise.withResolvers<GitHubStatus>();
      account.mockReturnValueOnce(changedAccount.promise);
      const stale: GitHubSignInEvent[] = [];
      const stopStale = executor.onLoginUpdate((event) => stale.push(event));
      expect(stale).toEqual([]);
      changedAccount.resolve({ status: "signed-out" });
      await changedAccount.promise;
      expect(stale).toEqual([]);
      stopStale();
      const forgotten: GitHubSignInEvent[] = [];
      const stopForgotten = executor.onLoginUpdate((event) =>
        forgotten.push(event)
      );
      expect(forgotten).toEqual([]);
      stopForgotten();
    }
    off();
    stopReplay();
  }
);
