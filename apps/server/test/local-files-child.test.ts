/** App file helpers over the production public host, with isolated local files. */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RunnerCallError,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { getSessionFile, putSessionFile } from "../src/files/session-file.js";
import { startPublicRunner } from "./helpers/public-runner.js";
import {
  runnerDirectory,
  controllerPlacement,
} from "./helpers/runner-host-public.js";
let root: string, fixture: Awaited<ReturnType<typeof startPublicRunner>>;
const id = "agt_files",
  handle = sessionFromWire(id);
beforeAll(async () => {
  root = await mkdtemp("/tmp/app-local-files-");
  fixture = await startPublicRunner({
    env: { HOME: root, PATH: process.env.PATH! },
    agents: [{ id, cwd: root, worktreePath: null, workspacePath: null }],
  });
  await vi.waitFor(() =>
    fixture.lifecycle
      .connection()!
      .call("workspace.describe", { session: handle })
  );
});
afterAll(async () => {
  await fixture?.stop();
  await rm(root, { recursive: true, force: true });
});
function through(child?: Runner) {
  return runnerDirectory(
    { child: () => child },
    {
      id,
      cwd: root,
      worktreePath: null,
      workspacePath: null,
      placement: controllerPlacement(),
    }
  ).for(controllerPlacement());
}
it("hands unreadable prompt paths and missing references through the real host without reading them", async () => {
  const unreadable = path.join(root, "prompt.txt"),
    missing = path.join(root, "missing.txt");
  await writeFile(unreadable, "secret");
  await chmod(unreadable, 0o000);
  try {
    const runner = through(fixture.lifecycle.connection());
    expect(
      await putSessionFile(runner, handle, unreadable, "prompt.txt", "prompt")
    ).toBe(unreadable);
    await expect(
      putSessionFile(runner, handle, missing, "missing.txt", "prompt")
    ).rejects.toThrow();
    expect(
      await putSessionFile(runner, handle, missing, "missing.txt", "reference")
    ).toBe(missing);
  } finally {
    await chmod(unreadable, 0o600);
  }
});
it("keeps uncapped download bytes and structured missing-file errors through the real host", async () => {
  const file = path.join(root, "large.bin"),
    bytes = Buffer.alloc(21 * 1024 * 1024, 127);
  await writeFile(file, bytes);
  const runner = through(fixture.lifecycle.connection());
  expect((await getSessionFile(runner, handle, file)).equals(bytes)).toBe(true);
  await expect(
    getSessionFile(runner, handle, file + ".missing")
  ).rejects.toMatchObject({
    code: "not_found",
    details: { path: file + ".missing" },
  });
});
it.each(["put", "get"] as const)(
  "reports an unavailable runner for app %s",
  async (kind) => {
    const runner = through();
    const file = path.join(root, "not-available");
    await expect(
      kind === "put"
        ? putSessionFile(runner, handle, file, "x", "prompt")
        : getSessionFile(runner, handle, file)
    ).rejects.toMatchObject({ code: "unavailable" });
  }
);
it("does not submit an app upload twice after a lost runner reply", async () => {
  const call = vi.fn(async (_op: string, _input: unknown) => {
    throw new RunnerCallError({
      code: "unknown_outcome",
      message: "Fixture lost upload reply",
    });
  });
  const runner = { call } as Pick<Runner, "call">;
  await expect(
    putSessionFile(
      runner,
      handle,
      path.join(root, randomUUID()),
      "lost.txt",
      "prompt"
    )
  ).rejects.toMatchObject({ code: "unknown_outcome" });
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0]?.[0]).toBe("files.put");
});
