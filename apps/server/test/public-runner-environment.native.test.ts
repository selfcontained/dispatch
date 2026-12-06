import { mkdtemp, rm, writeFile, chmod, access } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { startPublicRunner } from "./helpers/public-runner.js";

afterEach(() => vi.unstubAllEnvs());
it("starts independently of application timer mocks and ignores ambient engine CLIs", async () => {
  const home = await mkdtemp("/tmp/public-runner-hermetic-");
  const cli = join(home, "claude");
  const invoked = join(home, "ambient-cli-invoked");
  await writeFile(
    cli,
    '#!/bin/sh\nprintf invoked > "$(dirname "$0")/ambient-cli-invoked"\nexit 77\n'
  );
  await chmod(cli, 0o755);
  vi.stubEnv("PATH", `${home}:${process.env.PATH}`);
  const timer = vi.spyOn(globalThis, "setTimeout");
  let fixture: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  try {
    fixture = await startPublicRunner({
      env: { HOME: home, PATH: process.env.PATH! },
      agents: [{ id: "agt_hermetic", cwd: home }],
    });
    expect(timer.mock.calls.some(([, delay]) => delay === 15_000)).toBe(false);
    await expect(
      fixture.lifecycle.connection()!.call("workspace.describe", {
        session: sessionFromWire("agt_hermetic"),
      })
    ).resolves.toBeDefined();
    const inventory = await fixture.lifecycle
      .connection()!
      .call("engine.list", {
        refresh: true,
        include: ["version"],
      });
    expect(inventory.entries).toHaveLength(4);
    expect(inventory.entries.every((entry) => !entry.installed)).toBe(true);
    await expect(access(invoked)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    timer.mockRestore();
    await fixture?.stop();
    await rm(home, { recursive: true, force: true });
  }
});
