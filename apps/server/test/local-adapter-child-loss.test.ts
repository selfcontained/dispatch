import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import {
  RunnerCallError,
  sessionFromWire,
  type Runner,
} from "@dispatch/runner-protocol/contract";
import { startPublicRunner } from "./helpers/public-runner.js";
import {
  runnerDirectory,
  defaultRunnerPlacement,
} from "./helpers/runner-host-public.js";
import { putSessionFile } from "../src/files/session-file.js";
it("surfaces a lost upload acknowledgement without retrying or changing the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "app-upload-loss-"));
  const file = join(root, "upload.txt");
  await writeFile(file, "bytes");
  const host = await startPublicRunner({
    env: { HOME: root, PATH: process.env.PATH! },
  });
  try {
    const peer = host.lifecycle.connection()!;
    const call = vi.fn(async (op, input, opts) => {
      if (op === "files.put")
        throw new RunnerCallError({
          code: "unknown_outcome",
          message: "Upload reply lost",
        });
      return peer.call(op, input, opts);
    });
    const child = { ...peer, call } as Runner;
    const runner = child;
    await expect(
      putSessionFile(
        runner,
        sessionFromWire("agt_childloss1"),
        file,
        "upload.txt",
        "prompt"
      )
    ).rejects.toMatchObject({ code: "unknown_outcome" });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).toBe("files.put");
    expect(await readFile(file, "utf8")).toBe("bytes");
  } finally {
    await host.stop();
    await rm(root, { recursive: true, force: true });
  }
});
