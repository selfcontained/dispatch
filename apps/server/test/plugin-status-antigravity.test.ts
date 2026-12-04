import { execFileSync } from "node:child_process";
import { DISPATCH_PLUGIN } from "@dispatch/runner-protocol/distribution";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  applyPluginUpdate,
  checkPluginStatus,
  createPluginStatusChecker,
  type PluginSource,
} from "../../../packages/runner/src/workload/shared/plugin-status.js";
import type {
  CommandRunner,
  RunCommandResult,
} from "../../../packages/runner/src/workload/shared/lib/run-command.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../.."
);
const SKILLS = ["brain", "communicate", "tasks"];

type Call = {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
};

/** Ordered canned results; an Error rejects, as the real runCommand does on a non-zero exit. */
function fakeRunner(responses: Array<RunCommandResult | Error>) {
  const calls: Call[] = [];
  let i = 0;
  const runner: CommandRunner = async (command, args, opts) => {
    calls.push({ command, args, env: opts?.env, timeoutMs: opts?.timeoutMs });
    const next = responses[i++];
    if (next instanceof Error) throw next;
    if (!next) throw new Error(`fakeRunner: no response queued for call ${i}`);
    return next;
  };
  return { runner, calls };
}

const ok = (stdout = ""): RunCommandResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
});
const fail = (stderr = "boom"): Error =>
  new Error(`Command failed, exitCode=1, stderr=${stderr}`);
/** A spawn failure for a binary that isn't there; Node and Bun both set code ENOENT. */
const missingCli = (message: string): Error =>
  Object.assign(new Error(message), { code: "ENOENT" });

function agyList(
  entries: Array<{
    name: string;
    version?: string;
    enabled?: boolean;
    skills?: string[];
  }>
): RunCommandResult {
  return ok(
    JSON.stringify(
      entries.map((e) => ({
        source: "local",
        path: `/home/me/.gemini/config/plugins/${e.name}`,
        ...e,
      }))
    )
  );
}

/** A source checkout as refreshPluginSource leaves it: a .git dir plus the plugin tree. */
async function writeSource(
  dir: string,
  version: string,
  skills = SKILLS
): Promise<void> {
  const plugin = path.join(dir, "plugins", "dispatch");
  await mkdir(path.join(dir, ".git"), { recursive: true });
  await mkdir(path.join(plugin, ".claude-plugin"), { recursive: true });
  await writeFile(
    path.join(plugin, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "dispatch", version })
  );
  for (const skill of skills) {
    await mkdir(path.join(plugin, "skills", skill), { recursive: true });
    await writeFile(
      path.join(plugin, "skills", skill, "SKILL.md"),
      `---\nname: ${skill}\n---\n`
    );
  }
}

describe("antigravity plugin status", () => {
  let tmp: string;
  let source: PluginSource;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "agy-plugin-status-"));
    source = {
      plugin: DISPATCH_PLUGIN,
      dir: path.join(tmp, "source"),
      git: "git",
    };
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const check = (runner: CommandRunner) =>
    checkPluginStatus("antigravity", "agy", runner, undefined, source);

  it("reports absent when agy lists no dispatch plugin, without touching the source", async () => {
    const { runner, calls } = fakeRunner([
      agyList([{ name: "dispatch-tools", version: "9.9.9", enabled: true }]),
    ]);
    expect(await check(runner)).toEqual({
      agentType: "antigravity",
      installed: false,
      enabled: false,
      currentVersion: null,
      latestVersion: null,
      updateAvailable: false,
    });
    expect(calls.map((c) => c.args)).toEqual([["plugin", "list", "--json"]]);
    // Routine probes must never let agy replace itself in the background.
    expect(calls[0].env).toMatchObject({
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
  });

  it("reports an installed, current plugin with its skills", async () => {
    await writeSource(source.dir, "0.9.0");
    const { runner, calls } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
      ok(), // git fetch
      ok(), // git reset
    ]);
    expect(await check(runner)).toEqual({
      agentType: "antigravity",
      installed: true,
      enabled: true,
      currentVersion: "0.9.0",
      latestVersion: "0.9.0",
      updateAvailable: false,
      skillCount: 3,
    });
    expect(calls[1]).toMatchObject({
      command: "git",
      args: ["-C", source.dir, "fetch", "--depth", "1", "origin", "main"],
    });
    expect(calls[2].args).toEqual([
      "-C",
      source.dir,
      "reset",
      "--hard",
      "FETCH_HEAD",
    ]);
  });

  it("reports an outdated plugin as updatable", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
      ok(),
      ok(),
    ]);
    expect(await check(runner)).toMatchObject({
      installed: true,
      currentVersion: "0.9.0",
      latestVersion: "0.9.1",
      updateAvailable: true,
    });
  });

  it("shows a disabled plugin as disabled without offering the update", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: false, skills: SKILLS },
      ]),
      ok(),
      ok(),
    ]);
    expect(await check(runner)).toMatchObject({
      installed: true,
      enabled: false,
      updateAvailable: false,
    });
  });

  it("falls back to a readable snapshot without recloning when the fetch fails", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner, calls } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
      fail("offline"), // git fetch
    ]);
    expect(await check(runner)).toMatchObject({
      latestVersion: "0.9.1",
      updateAvailable: true,
    });
    // Offline, a reclone would only add another network timeout while the
    // whole plugins section waits.
    expect(calls).toHaveLength(2);
    expect(await readdir(path.dirname(source.dir))).toEqual(["source"]);
  });

  it("repairs a readable snapshot stuck behind a stale git lock", async () => {
    await writeSource(source.dir, "0.9.0");
    const { runner, calls } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
      fail(
        `fatal: Unable to create '${source.dir}/.git/shallow.lock': File exists.`
      ), // git fetch
      ok(), // git clone
      ok(), // git sparse-checkout (seeded below)
    ]);
    const seeding: CommandRunner = async (command, args, opts) => {
      if (args[2] === "sparse-checkout") await writeSource(args[1]!, "0.9.1");
      return await runner(command, args, opts);
    };
    expect(await check(seeding)).toMatchObject({
      latestVersion: "0.9.1",
      updateAvailable: true,
    });
    expect(calls[2].args[0]).toBe("clone");
  });

  it("repairs an unreadable snapshot during a status check", async () => {
    await mkdir(path.join(source.dir, ".git"), { recursive: true });
    const { runner, calls } = fakeRunner([
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
      fail("offline"), // git fetch
      fail("offline"), // git clone into staging
    ]);
    expect(await check(runner)).toMatchObject({
      latestVersion: null,
      updateAvailable: false,
    });
    expect(calls[2].args[0]).toBe("clone");
    // The failed clone left the existing checkout in place.
    expect(await readdir(path.dirname(source.dir))).toEqual(["source"]);
  });

  it("keeps the installed version when no source has ever been downloaded", async () => {
    const { runner } = fakeRunner([
      agyList([{ name: "dispatch", version: "0.9.0", enabled: true }]),
      fail("offline"), // git clone
    ]);
    expect(await check(runner)).toMatchObject({
      installed: true,
      currentVersion: "0.9.0",
      latestVersion: null,
      updateAvailable: false,
    });
  });

  it.each([
    {
      name: "missing CLI under Node",
      response: missingCli("spawn agy ENOENT"),
      message: "Could not find this CLI. Install it, then retry.",
    },
    {
      name: "missing CLI under Bun",
      response: missingCli('Executable not found in $PATH: "agy"'),
      message: "Could not find this CLI. Install it, then retry.",
    },
    {
      name: "failing CLI",
      response: fail("unknown command plugin"),
      message: expect.stringContaining("Could not check this CLI"),
    },
    {
      name: "unparseable output",
      response: ok("Installed plugins:\n- dispatch (enabled, 0.9.0)"),
      message: expect.stringContaining("Could not check this CLI"),
    },
    {
      name: "non-array JSON",
      response: ok(JSON.stringify({ installed: [] })),
      message: expect.stringContaining("Could not check this CLI"),
    },
  ])(
    "distinguishes a failed probe ($name) from a missing plugin",
    async ({ response, message }) => {
      const { runner, calls } = fakeRunner([response]);
      const status = await check(runner);
      expect(status).toMatchObject({
        installed: false,
        updateAvailable: false,
        detectionError: message,
      });
      expect(calls).toHaveLength(1);
    }
  );
});

describe("antigravity plugin install and update", () => {
  let tmp: string;
  let source: PluginSource;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "agy-plugin-apply-"));
    source = {
      plugin: DISPATCH_PLUGIN,
      dir: path.join(tmp, "source"),
      git: "git",
    };
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const apply = (runner: CommandRunner, action: "install" | "update") =>
    applyPluginUpdate("antigravity", "agy", runner, undefined, action, source);

  it("refreshes the source, installs it, and verifies version and skills", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner, calls } = fakeRunner([
      ok(), // git fetch
      ok(), // git reset
      ok('Installed plugin "dispatch"'),
      agyList([
        { name: "dispatch", version: "0.9.1", enabled: true, skills: SKILLS },
      ]),
      ok(), // re-check reads the existing snapshot (no refresh)
    ]);
    const result = await apply(runner, "update");
    expect(result.error).toBeNull();
    expect(result.probeFailed).toBe(false);
    expect(result.status).toMatchObject({
      installed: true,
      currentVersion: "0.9.1",
      latestVersion: "0.9.1",
      updateAvailable: false,
      skillCount: 3,
    });
    expect(calls.map((c) => [c.command, ...c.args.slice(0, 3)])).toEqual([
      ["git", "-C", source.dir, "fetch"],
      ["git", "-C", source.dir, "reset"],
      [
        "agy",
        "plugin",
        "install",
        path.join(source.dir, "plugins", "dispatch"),
      ],
      ["agy", "plugin", "list", "--json"],
    ]);
    expect(calls[2].env).toMatchObject({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    // Returned to the client on failure, so they never carry local paths.
    expect(result.ranCommands.join("\n")).not.toContain(tmp);
  });

  it("installs from a fresh sparse clone when there is no snapshot yet", async () => {
    const { runner, calls } = fakeRunner([
      ok(), // git clone
      ok(), // git sparse-checkout (seeded below)
      ok(), // agy plugin install
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
    ]);
    // Make the sparse-checkout step populate the staging dir, as git would.
    const seeding: CommandRunner = async (command, args, opts) => {
      if (args[2] === "sparse-checkout") await writeSource(args[1]!, "0.9.0");
      return await runner(command, args, opts);
    };
    const result = await apply(seeding, "install");
    expect(result.error).toBeNull();
    expect(calls[0].args).toEqual([
      "clone",
      "--depth",
      "1",
      "--filter=blob:none",
      "--sparse",
      "--branch",
      "main",
      "https://github.com/selfcontained/dispatch.git",
      expect.stringContaining(`${source.dir}.staging-`),
    ]);
    expect(calls[1].args.slice(2)).toEqual([
      "sparse-checkout",
      "set",
      path.join("plugins", "dispatch"),
    ]);
    expect(await readdir(tmp)).toEqual(["source"]);
  });

  it("stops before agy when the source can't be downloaded", async () => {
    const { runner, calls } = fakeRunner([
      fail("offline"), // git clone
      agyList([]), // re-check
    ]);
    const result = await apply(runner, "install");
    expect(result.error).toBe("Failed to download the Dispatch plugin.");
    expect(result.status.installed).toBe(false);
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  it("reclones a stale snapshot whose fetch fails before installing", async () => {
    await writeSource(source.dir, "0.9.0");
    const { runner, calls } = fakeRunner([
      fail("corrupt pack"), // git fetch
      ok(), // git clone
      ok(), // git sparse-checkout (seeded below)
      ok(), // agy plugin install
      agyList([
        { name: "dispatch", version: "0.9.1", enabled: true, skills: SKILLS },
      ]),
    ]);
    const seeding: CommandRunner = async (command, args, opts) => {
      if (args[2] === "sparse-checkout") await writeSource(args[1]!, "0.9.1");
      return await runner(command, args, opts);
    };
    const result = await apply(seeding, "update");
    expect(result.error).toBeNull();
    expect(result.status.currentVersion).toBe("0.9.1");
    expect(calls[1].args[0]).toBe("clone");
  });

  it("gives the steps that download files a network timeout", async () => {
    await writeSource(source.dir, "0.9.1");
    const fetchPath = fakeRunner([
      ok(), // git fetch
      ok(), // git reset
      ok(),
      agyList([
        { name: "dispatch", version: "0.9.1", enabled: true, skills: SKILLS },
      ]),
    ]);
    await apply(fetchPath.runner, "update");
    const reset = fetchPath.calls.find((c) => c.args.includes("reset"))!;
    expect(reset.timeoutMs).toBeGreaterThanOrEqual(15_000);

    await rm(source.dir, { recursive: true, force: true });
    const clonePath = fakeRunner([
      ok(), // git clone
      ok(), // git sparse-checkout
      ok(),
      agyList([]),
    ]);
    const seeding: CommandRunner = async (command, args, opts) => {
      if (args[2] === "sparse-checkout") await writeSource(args[1]!, "0.9.1");
      return await clonePath.runner(command, args, opts);
    };
    await apply(seeding, "install");
    const sparse = clonePath.calls.find((c) =>
      c.args.includes("sparse-checkout")
    )!;
    expect(sparse.timeoutMs).toBeGreaterThanOrEqual(30_000);
  });

  it("reports a failed agy install with the rechecked status", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      ok(),
      ok(),
      fail("plugin.json invalid"),
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
    ]);
    const result = await apply(runner, "update");
    expect(result.error).toBe("Failed to update the plugin.");
    expect(result.status).toMatchObject({
      currentVersion: "0.9.0",
      updateAvailable: true,
    });
  });

  it("does not report success when agy still shows the old version", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      ok(),
      ok(),
      ok(),
      agyList([
        { name: "dispatch", version: "0.9.0", enabled: true, skills: SKILLS },
      ]),
    ]);
    const result = await apply(runner, "update");
    expect(result.error).toBe("Antigravity reports v0.9.0, expected v0.9.1.");
    expect(result.probeFailed).toBe(true);
  });

  it("does not report success when a skill failed to load", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      ok(),
      ok(),
      ok(),
      agyList([
        {
          name: "dispatch",
          version: "0.9.1",
          enabled: true,
          skills: ["brain", "tasks"],
        },
      ]),
    ]);
    const result = await apply(runner, "update");
    expect(result.error).toBe("Antigravity is missing skills: communicate.");
  });

  it("does not report success when agy omits the plugin's skills", async () => {
    await writeSource(source.dir, "0.9.1");
    const { runner } = fakeRunner([
      ok(),
      ok(),
      ok(),
      agyList([{ name: "dispatch", version: "0.9.1", enabled: true }]),
    ]);
    const result = await apply(runner, "install");
    expect(result.error).toBe(
      "Antigravity did not report the plugin's skills."
    );
  });
});

/**
 * A stand-in `agy` covering only the documented plugin commands. It keeps
 * installed plugins under its own isolated home, reads the plugin's
 * `.claude-plugin/plugin.json` the way agy 1.5.21 loaded the Dispatch plugin,
 * and replaces a plugin on reinstall.
 */
function fakeAgyScript(home: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = ${JSON.stringify(path.join(home, ".gemini", "config", "plugins"))};
const [group, cmd, arg] = process.argv.slice(2);
if (process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(3);
if (group !== "plugin") process.exit(2);
const manifest = (dir) =>
  JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin", "plugin.json"), "utf8"));
const skills = (dir) =>
  fs.existsSync(path.join(dir, "skills"))
    ? fs.readdirSync(path.join(dir, "skills")).sort()
    : [];
if (cmd === "list" && arg === "--json") {
  const names = fs.existsSync(root) ? fs.readdirSync(root) : [];
  process.stdout.write(JSON.stringify(names.map((name) => {
    const dir = path.join(root, name);
    return { name, enabled: true, version: manifest(dir).version, source: "local", path: dir, skills: skills(dir) };
  })));
} else if (cmd === "install" && arg) {
  const { name } = manifest(arg);
  fs.rmSync(path.join(root, name), { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(arg, path.join(root, name), { recursive: true });
  process.stdout.write('Installed plugin "' + name + '"\\n');
} else process.exit(2);
`;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

async function bumpVersion(repo: string, version: string): Promise<void> {
  for (const sub of [".claude-plugin", ".codex-plugin"]) {
    const file = path.join(repo, "plugins", "dispatch", sub, "plugin.json");
    const manifest = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...manifest, version }, null, 2));
  }
  git(repo, "commit", "-qam", `v${version}`);
}

/**
 * Install then update the real Dispatch plugin tree through real git against
 * a local repository, with every plugin write confined to a temporary home.
 * No network and no model calls. Set DISPATCH_TEST_AGY_BIN to run the same
 * flow against a real agy, isolated by a HOME-overriding wrapper.
 */
describe.each([
  { cli: "fake agy", realBin: undefined },
  ...(process.env.DISPATCH_TEST_AGY_BIN
    ? [{ cli: "real agy", realBin: process.env.DISPATCH_TEST_AGY_BIN }]
    : []),
])(
  "antigravity install and update in an isolated plugin dir ($cli)",
  ({ realBin }) => {
    let tmp: string;
    beforeEach(async () => {
      tmp = await mkdtemp(path.join(os.tmpdir(), "agy-plugin-isolated-"));
    });
    afterEach(async () => {
      await rm(tmp, { recursive: true, force: true });
    });

    it("installs, detects the update, applies it and verifies all skills", async () => {
      const home = path.join(tmp, "home");
      const repo = path.join(tmp, "repo");
      const bin = path.join(tmp, "agy");
      await mkdir(home, { recursive: true });
      await cp(
        path.join(repoRoot, "plugins", "dispatch"),
        path.join(repo, "plugins", "dispatch"),
        { recursive: true }
      );
      git(repo, "init", "-q", "-b", "main");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "plugin");
      await writeFile(
        bin,
        realBin
          ? `#!/bin/sh\nHOME=${JSON.stringify(home)} exec ${JSON.stringify(realBin)} "$@"\n`
          : fakeAgyScript(home)
      );
      await chmod(bin, 0o755);

      const shipped = JSON.parse(
        await readFile(
          path.join(
            repo,
            "plugins",
            "dispatch",
            ".claude-plugin",
            "plugin.json"
          ),
          "utf8"
        )
      ).version as string;
      const skillCount = (
        await readdir(path.join(repo, "plugins", "dispatch", "skills"))
      ).length;

      const checker = createPluginStatusChecker({
        binFor: () => bin,
        pluginSource: {
          plugin: DISPATCH_PLUGIN,
          dir: path.join(tmp, "state", "plugin-source"),
          git: "git",
          repo: `file://${repo}`,
        },
      });

      expect(await checker.getStatus("antigravity")).toMatchObject({
        installed: false,
      });
      expect(
        (await checker.getStatus("antigravity")).detectionError
      ).toBeUndefined();

      const installed = await checker.install("antigravity");
      expect(installed.error).toBeNull();
      expect(installed.status).toMatchObject({
        installed: true,
        enabled: true,
        currentVersion: shipped,
        latestVersion: shipped,
        updateAvailable: false,
        skillCount,
      });

      await bumpVersion(repo, "99.0.0");
      expect(
        await checker.getStatus("antigravity", { forceRefresh: true })
      ).toMatchObject({
        currentVersion: shipped,
        latestVersion: "99.0.0",
        updateAvailable: true,
      });

      const updated = await checker.update("antigravity");
      expect(updated.error).toBeNull();
      expect(updated.status).toMatchObject({
        currentVersion: "99.0.0",
        updateAvailable: false,
        skillCount,
      });
      // Nothing escaped the isolated home.
      if (!realBin) {
        expect(
          await readdir(path.join(home, ".gemini", "config", "plugins"))
        ).toEqual(["dispatch"]);
      }
    }, 60_000);
  }
);
