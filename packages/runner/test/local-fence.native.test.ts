import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  superviseRunner,
  type LaunchedRunner,
} from "@dispatch/runner-client/launcher";
import { callLocalSocket } from "@dispatch/runner-client/transport/local-socket";
import {
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";

function bytes(root: string) {
  const files: Record<string, string> = {};
  function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else
        files[file.slice(root.length)] = createHash("sha256")
          .update(readFileSync(file))
          .digest("hex");
    }
  }
  walk(root);
  return files;
}
it("keeps probation frozen across a supervised restart without changing state bytes", async () => {
  const root = mkdtempSync("/tmp/frozen-restart-");
  mkdirSync(join(root, "retained"));
  writeFileSync(join(root, "retained", "receipt"), "rollback bytes\n");
  const before = bytes(root);
  const readies: LaunchedRunner[] = [];
  const waiters: Array<(runner: LaunchedRunner) => void> = [];
  const supervisor = superviseRunner({
    command: [
      process.env.BUN_BINARY ?? "bun",
      fileURLToPath(
        new URL("./fixtures/counting-runner-entry.ts", import.meta.url)
      ),
      "local-runner",
    ],
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: process.env.TMPDIR },
    start: {
      build: { version: "0.0.0-test" },
      roots: { state: root, files: root },
      config: { runnerId: "local", displayName: "Local", engines: [] },
    },
    frozen: () => true,
    backoff: { initialMs: 0, maxMs: 0 },
    onState: (state) => {
      if (state.state === "ready") {
        const waiting = waiters.shift();
        if (waiting) waiting(state.runner);
        else readies.push(state.runner);
      }
    },
  });
  const next = () =>
    new Promise<LaunchedRunner>((resolve) => {
      const ready = readies.shift();
      if (ready) resolve(ready);
      else waiters.push(resolve);
    });
  try {
    let previousPid: number | undefined;
    for (const generation of [0, 1]) {
      const runner = await next();
      expect(runner.pid).not.toBe(previousPid);
      expect(runner.ready.frozen).toBe(true);
      expect(bytes(root)).toEqual(before);
      await expect(
        callLocalSocket(
          runner.ready.socket,
          runner.ready.nonce,
          "session.launch",
          {
            session: sessionFromWire("s"),
            launchId: `probation-${generation}`,
            engine: "claude",
            directory: pathFromWire(root),
            model: null,
            effort: null,
            access: "default",
            resume: null,
            systemText: null,
            firstText: null,
            overflowNotice: null,
            env: {},
            mcp: [],
            owner: null,
          }
        )
      ).rejects.toMatchObject({ code: "fenced" });
      await expect(
        callLocalSocket(
          runner.ready.socket,
          runner.ready.nonce,
          "checkout.exec",
          {
            target: { path: pathFromWire(root) },
            guard: { path: "receipt", digest: "d" },
            argv: ["must-not-run"],
            env: {},
            timeoutMs: null,
            maxOutput: null,
            shell: "direct",
          }
        )
      ).rejects.toMatchObject({ code: "fenced" });
      expect(
        await runner.importBindings(
          [
            {
              session: "must-not-import",
              path: root,
              currentPath: null,
              worktree: null,
            },
          ],
          2000
        )
      ).toMatchObject({ frozen: true, added: 0, kept: 0 });
      expect(
        await callLocalSocket(
          runner.ready.socket,
          runner.ready.nonce,
          "runner.health",
          {}
        )
      ).toMatchObject({ version: "0.0.0-test" });
      expect(bytes(root)).toEqual(before);
      previousPid = runner.pid;
      if (generation === 0) process.kill(runner.pid, "SIGKILL");
    }
    await supervisor.stop();
    expect(bytes(root)).toEqual(before);
  } finally {
    await supervisor.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
