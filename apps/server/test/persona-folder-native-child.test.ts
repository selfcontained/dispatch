import { fifoWriter } from "./helpers/fifo.js";
import { recoveryChild } from "./helpers/child-recovery.js";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPersonas } from "../src/personas/loader.js";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { pathFromWire } from "@dispatch/runner-protocol/contract";
import { runnerDirectory } from "../../../packages/runner-host/src/runners/directory.js";
import { controllerPlacement } from "../../../packages/runner-host/src/runners/placement.js";
import { startTestLocalRunner } from "./helpers/local-runner-child.js";

it.each(["checkout.list", "checkout.read"] as const)(
  "native %s makes one child attempt and recovers through its own port",
  async (op) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "native-child-")));
    const directory = join(root, "files");
    await mkdir(directory);
    await writeFile(join(directory, "a.md"), "content");
    const request =
      op === "checkout.list"
        ? {
            target: { path: pathFromWire(directory) },
            path: "",
            mode: "native" as const,
          }
        : {
            target: { path: pathFromWire(directory) },
            path: "a.md",
            mode: "native" as const,
            encoding: "utf8" as const,
            maxBytes: null,
          };

    const healthy = await recoveryChild(root, "healthy");
    let interrupted: ReturnType<typeof startTestLocalRunner> | undefined;
    try {
      await healthy.session.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      const expected = await runnerDirectory({ child: () => healthy.session })
        .for(controllerPlacement())
        .call(op, request as never);

      await expect(
        runnerDirectory({})
          .for(controllerPlacement())
          .call(op, request as never)
      ).rejects.toMatchObject({ code: "unavailable" });

      const marker = join(root, "paused");
      await mkdir(join(root, "interrupted"));
      interrupted = startTestLocalRunner(join(root, "interrupted"), {
        backoffMs: 60000,
        env: { RUNNER_FIXTURE_NATIVE_PAUSE: marker },
      });
      await interrupted.session.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      const child = interrupted;
      const sent = vi.spyOn(child.session, "call");
      const pending = runnerDirectory({ child: () => child.session })
        .for(controllerPlacement())
        .call(op, request as never, { signal: AbortSignal.timeout(5000) });
      await vi.waitFor(
        async () => expect(await readFile(marker, "utf8")).toBe(op + "\n"),
        { timeout: 5000 }
      );

      process.kill(child.current()!.pid, "SIGKILL");
      await expect(pending).rejects.toMatchObject({ code: "unavailable" });
      await interrupted.stop();
      interrupted = startTestLocalRunner(join(root, "interrupted"));
      await interrupted.ready();
      await interrupted.session.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      expect(
        await runnerDirectory({ child: () => interrupted!.session })
          .for(controllerPlacement())
          .call(op, request as never)
      ).toEqual(expected);

      expect(sent.mock.calls.filter((args) => args[0] === op)).toHaveLength(1);
    } finally {
      await interrupted?.stop();
      await healthy.stop();

      await rm(root, { recursive: true, force: true });
    }
  }
);

it("restores controller-relative error spelling when the child has a different cwd", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "native-relative-child-"))
  );
  await mkdir(join(root, ".agents/personas"), { recursive: true });
  await symlink("missing", join(root, ".agents/personas/a.md"));
  await mkdir(join(root, "state"));
  await mkdir(join(root, "elsewhere"));
  const child = startTestLocalRunner(join(root, "state"), {
    env: { RUNNER_FIXTURE_CWD: join(root, "elsewhere") },
  });

  try {
    await child.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    const relative = path.relative(process.cwd(), root);
    const warnings: string[] = [];
    expect(
      await loadPersonas(relative, warnings, { child: () => child.session })
    ).toEqual([]);
    expect(warnings).toEqual([
      `Could not load persona .agents/personas/a.md: ENOENT: no such file or directory, open '${path.join(relative, ".agents/personas/a.md")}'`,
    ]);
  } finally {
    await child.stop();

    await rm(root, { recursive: true, force: true });
  }
});

it.each(["checkout.list", "checkout.read"] as const)(
  "native %s reports connection loss and recovers through the child",
  async (op) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "native-deadline-"))
    );
    await mkdir(join(root, "state"));
    const file = join(root, "a.md");
    if (op === "checkout.read") execFileSync("mkfifo", [file]);
    else await writeFile(file, "content");
    const marker = join(root, "paused");
    const child = startTestLocalRunner(join(root, "state"), {
      env: { RUNNER_FIXTURE_NATIVE_PAUSE: marker },
    });

    let stopped: number | undefined;
    try {
      await child.session.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      const sent = vi.spyOn(child.session, "call");
      const request =
        op === "checkout.list"
          ? {
              target: { path: pathFromWire(root) },
              path: "",
              mode: "native" as const,
            }
          : {
              target: { path: pathFromWire(root) },
              path: "a.md",
              mode: "native" as const,
              encoding: "utf8" as const,
              maxBytes: null,
            };
      let settled = false;
      const pending = runnerDirectory({ child: () => child.session })
        .for(controllerPlacement())
        .call(op, request as never)
        .finally(() => {
          settled = true;
        });
      await vi.waitFor(
        async () => expect(await readFile(marker, "utf8")).toBe(op + "\n"),
        { timeout: 5000 }
      );
      // While the child holds the read (stopped, or merely slow) it is
      // waited for: nothing is read here, whatever the time.
      stopped = child.current()!.pid;
      process.kill(stopped, "SIGSTOP");
      await new Promise((resolve) => setTimeout(resolve, 500));

      // The child dies: its connection is lost and the read is made here once.
      process.kill(stopped, "SIGKILL");
      stopped = undefined;
      await expect(pending).rejects.toMatchObject({ code: "unavailable" });
      expect(settled).toBe(true);
      expect(sent.mock.calls.filter((args) => args[0] === op)).toHaveLength(1);
      expect(sent.mock.calls.find((args) => args[0] === op)![2]).toMatchObject({
        wait: false,
      });
    } finally {
      if (stopped) process.kill(stopped, "SIGCONT");
      await child.stop();

      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each(["checkout.list", "checkout.read"] as const)(
  "native %s caller cancellation does not become a fallback",
  async (op) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "native-cancel-"))
    );
    await mkdir(join(root, "state"));
    await writeFile(join(root, "a.md"), "content");
    const marker = join(root, "paused");
    const child = startTestLocalRunner(join(root, "state"), {
      env: { RUNNER_FIXTURE_NATIVE_PAUSE: marker },
    });

    try {
      await child.session.call(
        "runner.describe",
        {},
        { wait: true, signal: AbortSignal.timeout(5000) }
      );
      const controller = new AbortController();
      const request =
        op === "checkout.list"
          ? {
              target: { path: pathFromWire(root) },
              path: "",
              mode: "native" as const,
            }
          : {
              target: { path: pathFromWire(root) },
              path: "a.md",
              mode: "native" as const,
              encoding: "utf8" as const,
              maxBytes: null,
            };
      const pending = runnerDirectory({ child: () => child.session })
        .for(controllerPlacement())
        .call(op, request as never, { signal: controller.signal });
      const rejected = expect(pending).rejects.toMatchObject({
        code: "cancelled",
      });
      await vi.waitFor(
        async () => expect(await readFile(marker, "utf8")).toBe(op + "\n"),
        { timeout: 5000 }
      );
      controller.abort();
      await rejected;
    } finally {
      await child.stop();

      await rm(root, { recursive: true, force: true });
    }
  }
);

// A live child keeps its original read, however long it takes: one reader.
it("preserves a FIFO's bytes while the child's read waits for its writer", async () => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "native-fifo-inflight-"))
  );
  await mkdir(join(root, "state"));
  const file = join(root, "a.md");
  execFileSync("mkfifo", [file]);
  const child = startTestLocalRunner(join(root, "state"));

  let writer: ReturnType<typeof fifoWriter> | undefined;
  try {
    await child.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(5000) }
    );
    const pending = runnerDirectory({ child: () => child.session })
      .for(controllerPlacement())
      .call("checkout.read", {
        target: { path: pathFromWire(root) },
        path: "a.md",
        mode: "native",
        encoding: "utf8",
        maxBytes: null,
      });
    writer = fifoWriter(file);
    const prefix = "p".repeat(256 * 1024);
    const suffix = "s".repeat(256 * 1024);
    await writer.writeFile(prefix);
    // The reader is alive and responsive while awaiting more FIFO input.
    await child.session.call(
      "runner.describe",
      {},
      { wait: true, signal: AbortSignal.timeout(1000) }
    );
    await new Promise((resolve) => setTimeout(resolve, 750));
    await writer.writeFile(suffix);
    await writer.close();
    writer = undefined;
    const reply = await pending;
    expect(reply?.data.length).toBe(prefix.length + suffix.length);
    expect(reply?.data).toBe(prefix + suffix);
  } finally {
    await writer?.dispose();
    await child.stop();

    await rm(root, { recursive: true, force: true });
  }
});
