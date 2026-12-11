import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  access,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { localSessionHandlers } from "../src/local/sessions.js";

it("forgets delivery files without releasing the checkout recovery receipt or binding", async () => {
  const root = await mkdtemp("/tmp/session-forget-");
  const directory = join(root, "agt_forget");
  await mkdir(directory);
  await writeFile(join(directory, "host.log"), "old delivery");
  await writeFile(join(directory, "workspace-preparation"), "checkout receipt");
  const retireBinding = vi.fn();
  const discardWorkspace = vi.fn();
  const handlers = localSessionHandlers({
    root,
    sweepMs: null,
    retireBinding,
    discardWorkspace,
    entry: {
      command() {
        throw new Error("must not start a process");
      },
      wrap() {
        throw new Error("must not wrap a process");
      },
      env: () => ({}),
      ownership: {
        create() {
          throw new Error("must not create ownership");
        },
        cleanup() {
          throw new Error("must not clean processes");
        },
        members() {
          throw new Error("must not inspect processes");
        },
      },
      prepare: async () => {},
    },
  });
  try {
    const forget = handlers.calls!["session.forget"]!;
    const request = { session: sessionFromWire("agt_forget") };
    const context = { receiveBlob: async () => {}, emit: () => {} };
    await forget(request, context);
    await forget(request, context);
    await expect(access(join(directory, "host.log"))).rejects.toThrow();
    expect(
      await readFile(join(directory, "workspace-preparation"), "utf8")
    ).toBe("checkout receipt");
    expect(retireBinding).not.toHaveBeenCalled();
    expect(discardWorkspace).not.toHaveBeenCalled();
  } finally {
    await handlers.stop();
    await rm(root, { recursive: true, force: true });
  }
});
