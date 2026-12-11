import "./setup-runner-identity.js";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import {
  RunnerCallError,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import { fakeRunner } from "./helpers/fake-runner.js";
import { putSessionFile } from "../src/files/session-file.js";
it("surfaces a lost upload acknowledgement without retrying or changing the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "app-upload-loss-"));
  const file = join(root, "upload.txt");
  await writeFile(file, "bytes");
  const host = fakeRunner({ now: () => 0 });
  const call = vi.fn(async () => {
    throw new RunnerCallError({
      code: "unknown_outcome",
      message: "Upload reply lost",
    });
  });
  host.on("files.put", call);
  try {
    const runner = host.runner;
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
    expect(host.calls.map(({ op }) => op)).toEqual(["files.put"]);
    expect(await readFile(file, "utf8")).toBe("bytes");
  } finally {
    host.close();
    await rm(root, { recursive: true, force: true });
  }
});
