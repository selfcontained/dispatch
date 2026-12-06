import "./setup-runner-identity.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveProjectRoot } from "../src/routes/projects.js";
import { createRunnerDirectory } from "@dispatch/runner-host";
import {
  hostPrivateState,
  hostEnginePorts,
} from "./helpers/runner-host-ports.js";
import { fixtureAssets } from "./fixtures/public-runner-config.js";
import { fileURLToPath } from "node:url";

it("anchors a relative controller folder before a child with a different cwd reads it", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "project-root-child-cwd-"))
  );
  const folder = path.join(root, "plain");
  await mkdir(folder);
  const childCwd = path.join(
    root,
    "child",
    ...Array.from({ length: 32 }, () => "deep")
  );
  await mkdir(childCwd, { recursive: true });
  const state = path.join(root, "state");
  await mkdir(state);
  const lifecycle = createRunnerDirectory({
    privateState: hostPrivateState,
    engines: hostEnginePorts,
    lifecycle: {
      pool: { query: async () => ({ rows: [] }) } as never,
      stateRoot: state,
      filesRoot: state,
      build: fixtureAssets.build,
      log: { info() {}, warn() {} },
      databaseReady: async () => {},
    },
  }).lifecycle!;
  try {
    await new Promise<void>((resolve) =>
      lifecycle.start({
        command: [
          "/usr/bin/env",
          "-i",
          `HOME=${root}`,
          `PATH=${process.env.PATH}`,
          "bun",
          fileURLToPath(
            new URL("./fixtures/project-root-public-entry.ts", import.meta.url)
          ),
          childCwd,
          "local-runner",
        ],
        frozen: false,
        onReady: resolve,
      })
    );
    const peer = lifecycle.connection()!;
    const session = { ...peer, call: vi.fn(peer.call.bind(peer)) };
    const registry = { child: () => session };
    const input = path.relative(process.cwd(), folder);
    const call = vi.spyOn(session, "call");
    expect(await resolveProjectRoot(input, registry)).toBe(folder);
    expect(call).toHaveBeenCalledWith(
      "path.resolve",
      {
        path: `${process.cwd()}${path.sep}${input}`,
        git: false,
        projectRoot: true,
      },
      // One attempt using the operation's normal transport deadline.
      { wait: false }
    );
    const missing = path.relative(process.cwd(), path.join(root, "missing"));
    // Compare with main's unchanged helper in the same Bun runtime as the real
    // app/child. Node and Bun label a failed realpath differently.
    const code = `import { realpath } from "node:fs/promises"; try { await realpath(${JSON.stringify(missing)}); } catch (error) { console.log(JSON.stringify(error.message)); }`;
    const expected = JSON.parse(
      execFileSync("bun", ["--no-env-file", "-e", code], {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      })
    );
    const failure = await resolveProjectRoot(missing, registry).catch(
      (error: Error) => error
    );
    expect((failure as Error).message).toBe(expected);
  } finally {
    await lifecycle.stop();
    await rm(root, { recursive: true, force: true });
  }
});
