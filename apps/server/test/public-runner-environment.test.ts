import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { startPublicRunner } from "./helpers/public-runner.js";

afterEach(() => vi.unstubAllEnvs());
it("starts independently of application timer mocks and ignores ambient engine CLIs", async () => {
  const home = await mkdtemp("/tmp/public-runner-hermetic-");
  const cli = join(home, "claude");
  await writeFile(cli, "#!/bin/sh\nsleep 60\n");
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
  } finally {
    timer.mockRestore();
    await fixture?.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it("can start a prepared runner with an intentionally Git-free PATH", async () => {
  const home = await mkdtemp("/tmp/public-runner-no-git-");
  let fixture: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  try {
    fixture = await startPublicRunner({ env: { HOME: home, PATH: "" } });
    await expect(
      fixture.lifecycle.connection()!.call("git.context", {
        target: { path: home as never },
      })
    ).rejects.toMatchObject({ code: "failed" });
  } finally {
    await fixture?.stop();
    await rm(home, { recursive: true, force: true });
  }
});
