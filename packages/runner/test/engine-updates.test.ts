import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  chmod,
  rm,
  realpath,
  stat,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  inspectInstallation,
  LatestVersions,
  updateEngine,
} from "../src/workload/agents/engine-updates.js";
import {
  engineVersion,
  type EngineStatus,
} from "../src/workload/agents/engine-availability.js";
const dirs: string[] = [];
let disposeProcesses: () => void;
beforeEach(() => {
  disposeProcesses = installJsFixtureProcesses();
});
afterEach(async () => {
  disposeProcesses();
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
  );
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function fixture(extra = "prefix") {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "engine-update-"))
  );
  dirs.push(home);
  const prefix = path.join(home, extra);
  const file = async (name: string, data: string) => {
    const at = path.join(prefix, name);
    await mkdir(path.dirname(at), { recursive: true, mode: 0o755 });
    await writeFile(at, data, { mode: 0o755 });
    return at;
  };
  await file(
    "lib/node_modules/@openai/codex/package.json",
    JSON.stringify({ name: "@openai/codex", bin: { codex: "bin/codex.js" } })
  );
  const real = await file(
    "lib/node_modules/@openai/codex/bin/codex.js",
    "#!/usr/bin/env node\nconsole.log('codex-cli 1.2.3');\n"
  );
  await file(
    "lib/node_modules/npm/package.json",
    JSON.stringify({ name: "npm" })
  );
  const npm = await file("lib/node_modules/npm/bin/npm-cli.js", "npm");
  await file("bin/node", "node");
  const bin = path.join(prefix, "bin/codex");
  await symlink(real, bin);
  await symlink(npm, path.join(prefix, "bin/npm"));
  const status: EngineStatus = {
    id: "codex",
    label: "Codex",
    installed: true,
    path: bin,
    version: "1.2.3",
    install: "npm i -g @openai/codex",
  };
  return { home, prefix, file, real, bin, status };
}
describe("selected installation", () => {
  it("runs agy update only for the official user-owned native location", async () => {
    const f = await fixture(".local");
    const versionScript = (version: string) =>
      `#!/usr/bin/env node\nif(process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true")process.exit(1);console.log("${version}");\n`;
    const bin = await f.file("bin/agy", versionScript("1.5.21"));
    const status = { ...f.status, id: "antigravity" as const, path: bin };
    // Mirror the native installer's umask 0002 before exercising the updater.
    for (const file of [f.home, f.prefix, path.dirname(bin), bin])
      await chmod(file, 0o775);
    expect(await inspectInstallation(status, f.home)).toMatchObject({
      source: "native",
      canUpdate: true,
      run: { executable: bin, args: ["update"] },
      latestKey: expect.stringMatching(/^agy:/),
    });
    vi.spyOn(os, "homedir").mockReturnValue(f.home);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: "1.6.0" })))
    );
    const runner = vi.fn(async () => {
      await f.file("bin/agy", versionScript("1.6.0"));
      return { exitCode: 0, stdout: "Updated", stderr: "" };
    });
    expect(
      await updateEngine(
        "antigravity",
        {
          antigravity: bin,
          claude: "/missing/claude",
          codex: "/missing/codex",
          opencode: "/missing/opencode",
        },
        runner
      )
    ).toMatchObject({ success: true, engine: { version: "1.6.0" } });
    expect(runner).toHaveBeenCalledWith(
      bin,
      ["update"],
      expect.not.objectContaining({
        env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }),
      })
    );
    const override = await f.file("other/agy", "custom");
    expect(
      (await inspectInstallation({ ...status, path: override }, f.home))
        .canUpdate
    ).toBe(false);
    await chmod(bin, 0o777);
    expect((await inspectInstallation(status, f.home)).canUpdate).toBe(false);
  });

  it("accepts native Antigravity's primary-group umask but reports unsafe ownership precisely", async () => {
    const f = await fixture(".local");
    const bin = await f.file(
      "bin/agy",
      "#!/usr/bin/env node\nconsole.log('1.5.22');\n"
    );
    const status = { ...f.status, id: "antigravity" as const, path: bin };
    for (const file of [f.home, f.prefix, path.dirname(bin), bin])
      await chmod(file, 0o775);
    expect((await inspectInstallation(status, f.home)).canUpdate).toBe(true);
    const gid = process.getgid!();
    const uid = process.getuid!();
    const group = vi.spyOn(process, "getgid").mockReturnValue(gid + 1);
    expect(await inspectInstallation(status, f.home)).toMatchObject({
      canUpdate: false,
      reason: expect.stringContaining(`writable by group ${gid}`),
    });
    group.mockRestore();
    const owner = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect(await inspectInstallation(status, f.home)).toMatchObject({
      canUpdate: false,
      reason: expect.stringContaining(`owned by UID ${uid}`),
    });
    owner.mockRestore();
    await chmod(bin, 0o777);
    expect(await inspectInstallation(status, f.home)).toMatchObject({
      canUpdate: false,
      reason: expect.stringContaining(`${bin} is writable by everyone`),
    });
    await chmod(bin, 0o755);
    const elsewhere = await f.file("package/agy", "package-managed");
    await rm(bin);
    await symlink(elsewhere, bin);
    expect(await inspectInstallation(status, f.home)).toMatchObject({
      canUpdate: false,
      reason: `Automatic Antigravity updates require a native binary at ${bin}; the selected path ${bin} resolves to ${elsewhere}.`,
    });
  });
  it.each(["home", "local", "bin directory", "executable"])(
    "rejects unsafe permissions on the native Antigravity %s",
    async (target) => {
      const f = await fixture(".local");
      const bin = await f.file("bin/agy", "native");
      const status = { ...f.status, id: "antigravity" as const, path: bin };
      const paths = {
        home: f.home,
        local: f.prefix,
        "bin directory": path.dirname(bin),
        executable: bin,
      };
      for (const file of Object.values(paths)) await chmod(file, 0o755);
      const file = paths[target as keyof typeof paths];
      await chmod(file, 0o775);
      const gid = (await stat(file)).gid;
      const group = vi.spyOn(process, "getgid").mockReturnValue(gid + 1);
      expect(await inspectInstallation(status, f.home)).toMatchObject({
        canUpdate: false,
        reason: `Antigravity update unavailable: ${file} is writable by group ${gid}; expected workload primary group ${gid + 1}.`,
      });
      group.mockRestore();
      await chmod(file, 0o777);
      expect(await inspectInstallation(status, f.home)).toMatchObject({
        canUpdate: false,
        reason: `Antigravity update unavailable: ${file} is writable by everyone.`,
      });
    }
  );
  it("refuses to run the native Antigravity updater as root", async () => {
    const f = await fixture(".local");
    const bin = await f.file("bin/agy", "native");
    vi.spyOn(process, "getuid").mockReturnValue(0);
    expect(
      await inspectInstallation(
        { ...f.status, id: "antigravity", path: bin },
        f.home
      )
    ).toMatchObject({
      canUpdate: false,
      reason:
        "Antigravity update unavailable: The updater must run as the non-root workload user.",
    });
  });
  it.each(["@opencode/cli", "opencode-ai"])(
    "reports and updates only the selected npm channel %s",
    async (packageName) => {
      const f = await fixture();
      const real = await f.file(
        `lib/node_modules/${packageName}/bin/opencode.exe`,
        "opencode"
      );
      await f.file(
        `lib/node_modules/${packageName}/package.json`,
        JSON.stringify({
          name: packageName,
          bin: { opencode: "bin/opencode.exe", opencode2: "bin/opencode.exe" },
        })
      );
      const bin = path.join(f.prefix, "bin/opencode");
      await symlink(real, bin);
      const result = await inspectInstallation(
        { ...f.status, id: "opencode", path: bin },
        f.home
      );
      expect(result).toMatchObject({
        source: "npm",
        realPath: real,
        probePath: bin,
        packageChannel: packageName,
        latestKey: `npm:${packageName}`,
        canUpdate: true,
      });
      expect(result.run?.args.at(-1)).toBe(`${packageName}@latest`);
      expect(result.migrationWarning).toEqual(
        packageName === "opencode-ai"
          ? expect.stringContaining("V1 channel")
          : undefined
      );
      await f.file(
        `lib/node_modules/${packageName}/package.json`,
        JSON.stringify({ name: packageName, bin: "wrong.exe" })
      );
      expect(
        (
          await inspectInstallation(
            { ...f.status, id: "opencode", path: bin },
            f.home
          )
        ).source
      ).toBe("unknown");
    }
  );
  it("recognizes the V2 Homebrew formula without switching the selected binary", async () => {
    const f = await fixture();
    const real = await f.file(
      "Cellar/opencode-v2/2.3.2/bin/opencode",
      "opencode"
    );
    await f.file("bin/brew", "brew");
    await f.file(
      "Cellar/opencode-v2/2.3.2/INSTALL_RECEIPT.json",
      JSON.stringify({
        source: {
          tap: "anomalyco/tap",
          path: path.join(
            f.prefix,
            "Library/Taps/anomalyco/homebrew-tap/opencode-v2.rb"
          ),
        },
      })
    );
    const bin = path.join(f.prefix, "bin/opencode");
    await symlink(real, bin);
    const result = await inspectInstallation(
      { ...f.status, id: "opencode", path: bin },
      f.home
    );
    expect(result).toMatchObject({
      source: "homebrew-formula",
      realPath: real,
      probePath: bin,
      packageChannel: "anomalyco/tap/opencode-v2",
      canUpdate: true,
      run: { args: ["upgrade", "--formula", "anomalyco/tap/opencode-v2"] },
    });
    expect(result.latestKey).toContain('"name":"anomalyco/tap/opencode-v2"');
    expect(result.migrationWarning).toBeUndefined();
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "opencode", path: real },
          f.home
        )
      ).canUpdate
    ).toBe(false);
  });

  it("follows symlinks and verifies package identity and adjacent npm", async () => {
    const f = await fixture();
    const result = await inspectInstallation(f.status, f.home);
    expect(result.source).toBe("npm");
    expect(result.realPath).toBe(f.real);
    expect(result.canUpdate).toBe(true);
    expect(result.run).toMatchObject({
      executable: path.join(f.prefix, "bin/node"),
      args: [
        path.join(f.prefix, "lib/node_modules/npm/bin/npm-cli.js"),
        "install",
        "--global",
        "--prefix",
        f.prefix,
        "@openai/codex@latest",
      ],
    });
  });
  it("leaves version managers, protected prefixes and unwritable targets manual", async () => {
    const f = await fixture(".nvm/versions/node/v22");
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
    const g = await fixture();
    expect(
      (await inspectInstallation(g.status, path.join(g.home, "other-home")))
        .canUpdate
    ).toBe(false);
    await chmod(path.join(g.prefix, "lib/node_modules"), 0o555);
    expect((await inspectInstallation(g.status, g.home)).canUpdate).toBe(false);
    await chmod(path.join(g.prefix, "lib/node_modules"), 0o755);
  });
  it("rejects misleading package prefixes and bin mappings", async () => {
    const f = await fixture();
    await f.file(
      "lib/node_modules/@openai/codex/package.json",
      JSON.stringify({ name: "fake", bin: "bin/codex.js" })
    );
    expect((await inspectInstallation(f.status, f.home)).source).toBe(
      "unknown"
    );
    await f.file(
      "lib/node_modules/@openai/codex/package.json",
      JSON.stringify({ name: "@openai/codex", bin: "other.js" })
    );
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
  });
  it("keeps group-writable npm and native installs manual", async () => {
    const f = await fixture();
    await chmod(f.prefix, 0o775);
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
    await chmod(f.prefix, 0o755);
    const nativeRoot = path.join(f.home, ".local/share/claude/versions");
    await mkdir(nativeRoot, { recursive: true, mode: 0o755 });
    const native = path.join(nativeRoot, "2.0.0");
    await writeFile(native, "claude", { mode: 0o755 });
    const launcher = path.join(f.home, ".local/bin/claude");
    await mkdir(path.dirname(launcher), { recursive: true, mode: 0o755 });
    await symlink(native, launcher);
    await chmod(nativeRoot, 0o775);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "claude", path: launcher },
          f.home
        )
      ).canUpdate
    ).toBe(false);
    await chmod(nativeRoot, 0o755);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "claude", path: launcher },
          f.home
        )
      ).canUpdate
    ).toBe(true);
  });
  it("rejects foreign ownership and world-writable mutation roots", async () => {
    const f = await fixture();
    await chmod(f.prefix, 0o777);
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
    await chmod(f.prefix, 0o755);
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
  });
  it("does not use an arbitrary PATH npm", async () => {
    const f = await fixture();
    await rm(path.join(f.prefix, "bin/npm"));
    expect((await inspectInstallation(f.status, f.home)).canUpdate).toBe(false);
  });
  it("detects native Claude and Homebrew source without trusting a prefix substring", async () => {
    const f = await fixture();
    const native = path.join(f.home, ".local/share/claude/versions/2.0.0");
    await mkdir(path.dirname(native), { recursive: true, mode: 0o755 });
    await writeFile(native, "claude", { mode: 0o755 });
    const launcher = path.join(f.home, ".local/bin/claude");
    await mkdir(path.dirname(launcher), { recursive: true, mode: 0o755 });
    await symlink(native, launcher);
    expect(
      await inspectInstallation(
        { ...f.status, id: "claude", path: launcher },
        f.home
      )
    ).toMatchObject({ source: "native", canUpdate: true });
    const brew = await f.file("Caskroom/codex/1.2.3/codex", "codex");
    await rm(f.bin);
    await symlink(brew, f.bin);
    expect(
      await inspectInstallation({ ...f.status, path: f.bin }, f.home)
    ).toMatchObject({
      source: "homebrew-cask",
      latestKey: "unknown:",
      canUpdate: false,
    });
    await f.file("bin/brew", "brew");
    await f.file(
      "Caskroom/codex/.metadata/INSTALL_RECEIPT.json",
      JSON.stringify({
        source: {
          path: "/tap/Casks/codex.json",
          tap: "homebrew/cask",
          version: "1.2.3",
        },
      })
    );
    expect(
      await inspectInstallation({ ...f.status, path: f.bin }, f.home)
    ).toMatchObject({
      source: "homebrew-cask",
      latestKey: "cask:codex",
      canUpdate: true,
      run: { args: ["upgrade", "--cask", "codex"] },
    });
    const formula = await f.file("Cellar/codex/1.2.3/bin/codex", "codex");
    await rm(f.bin);
    await symlink(formula, f.bin);
    await f.file("bin/brew", "brew");
    await f.file(
      "Cellar/codex/1.2.3/INSTALL_RECEIPT.json",
      JSON.stringify({
        source: { path: "/tap/Formula/codex.rb", tap: "homebrew/core" },
      })
    );
    expect(
      await inspectInstallation({ ...f.status, path: f.bin }, f.home)
    ).toMatchObject({
      source: "homebrew-formula",
      latestKey: "formula:codex",
      canUpdate: true,
    });
  });
  it("refreshes stale Homebrew metadata before an explicit upgrade", async () => {
    const f = await fixture();
    vi.spyOn(os, "homedir").mockReturnValue(f.home);
    await f.file("bin/brew", "brew");
    const binary = await f.file(
      "Cellar/codex/1.0.0/bin/codex",
      "#!/usr/bin/env node\nconsole.log('codex-cli 1.0.0');\n"
    );
    await f.file(
      "Cellar/codex/1.0.0/INSTALL_RECEIPT.json",
      JSON.stringify({
        source: { path: "/tap/Formula/codex.rb", tap: "homebrew/core" },
      })
    );
    await rm(f.bin);
    await symlink(binary, f.bin);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ versions: { stable: "2.0.0" } }))
      )
    );
    let refreshed = false;
    const runner = vi.fn(
      async (
        _command: string,
        args: string[],
        options?: { env?: NodeJS.ProcessEnv }
      ) => {
        if (args[0] === "update") {
          expect(options?.env?.HOMEBREW_NO_AUTO_UPDATE).toBeUndefined();
          refreshed = true;
          return { exitCode: 0, stdout: "Metadata refreshed", stderr: "" };
        }
        expect(refreshed).toBe(true);
        await f.file(
          "Cellar/codex/1.0.0/bin/codex",
          "#!/usr/bin/env node\nconsole.log('codex-cli 2.0.0');\n"
        );
        return { exitCode: 0, stdout: "Upgraded Codex", stderr: "" };
      }
    );
    expect(
      await updateEngine(
        "codex",
        {
          codex: f.bin,
          claude: "/missing-claude",
          opencode: "/missing-opencode",
        },
        runner
      )
    ).toMatchObject({
      success: true,
      output: "Metadata refreshed\n\nUpgraded Codex",
      engine: { version: "2.0.0" },
    });
    expect(runner.mock.calls.map((call) => call[1])).toEqual([
      ["update"],
      ["upgrade", "--formula", "codex"],
    ]);
    const failed = vi.fn(async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Refresh failed",
    }));
    expect(
      await updateEngine(
        "codex",
        {
          codex: f.bin,
          claude: "/missing-claude",
          opencode: "/missing-opencode",
        },
        failed
      )
    ).toMatchObject({ success: false, output: "Refresh failed" });
    expect(failed).toHaveBeenCalledOnce();
  });
  it("refreshes a replaced symlink even when the target mtime is unchanged", async () => {
    const f = await fixture();
    expect(await engineVersion(f.bin)).toBe("1.2.3");
    const old = await stat(f.real);
    const replacement = await f.file(
      "lib/node_modules/@openai/codex/bin/replacement.js",
      "#!/usr/bin/env node\nconsole.log('codex-cli 9.9.9');\n"
    );
    await utimes(replacement, old.atime, old.mtime);
    await rm(f.bin);
    await symlink(replacement, f.bin);
    expect(await engineVersion(f.bin)).toBe("9.9.9");
  });
  it("recognizes API-loaded cask receipts and qualified third-party formulae", async () => {
    const f = await fixture();
    await f.file("bin/brew", "brew");
    const cask = await f.file("Caskroom/codex/0.159.0/bin/codex", "codex");
    await rm(f.bin);
    await symlink(cask, f.bin);
    await f.file(
      "Caskroom/codex/.metadata/INSTALL_RECEIPT.json",
      JSON.stringify({
        loaded_from_api: true,
        loaded_from_internal_api: true,
        source: {
          tap: "homebrew/cask",
          version: "0.159.0",
          path: "/home/user/Library/Caches/Homebrew/api/internal/packages.arm64_tahoe.jws.json",
        },
        uninstall_artifacts: [{ binary: ["bin/codex"] }],
      })
    );
    expect(
      await inspectInstallation({ ...f.status, path: f.bin }, f.home)
    ).toMatchObject({
      canUpdate: true,
      source: "homebrew-cask",
      latestKey: "cask:codex",
      run: { args: ["upgrade", "--cask", "codex"] },
    });
    const formula = await f.file(
      "Cellar/opencode/1.18.32/bin/opencode",
      "opencode"
    );
    await f.file(
      "Cellar/opencode/1.18.32/INSTALL_RECEIPT.json",
      JSON.stringify({
        source: {
          tap: "anomalyco/tap",
          path: path.join(
            f.prefix,
            "Library/Taps/anomalyco/homebrew-tap/opencode.rb"
          ),
        },
      })
    );
    const opencodeBin = path.join(f.prefix, "bin/opencode");
    await symlink(formula, opencodeBin);
    const thirdParty = await inspectInstallation(
      { ...f.status, id: "opencode", path: opencodeBin },
      f.home
    );
    expect(thirdParty).toMatchObject({
      canUpdate: true,
      source: "homebrew-formula",
      run: { args: ["upgrade", "--formula", "anomalyco/tap/opencode"] },
    });
    await chmod(path.join(f.prefix, "bin"), 0o775);
    await chmod(formula, 0o555);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "opencode", path: opencodeBin },
          f.home
        )
      ).canUpdate
    ).toBe(true);
    await chmod(path.dirname(path.dirname(formula)), 0o555);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "opencode", path: opencodeBin },
          f.home
        )
      ).canUpdate
    ).toBe(false);
    await chmod(path.dirname(path.dirname(formula)), 0o755);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "opencode", path: formula },
          f.home
        )
      ).canUpdate
    ).toBe(false);
    const pinned = path.join(f.home, "custom-opencode");
    await symlink(formula, pinned);
    expect(
      (
        await inspectInstallation(
          { ...f.status, id: "opencode", path: pinned },
          f.home
        )
      ).canUpdate
    ).toBe(false);
    expect(thirdParty.packageChannel).toBe("anomalyco/tap/opencode");
    expect(thirdParty.migrationWarning).toContain(
      "conflicts with anomalyco/tap/opencode-v2"
    );
    expect(thirdParty.latestKey).toContain('"name":"anomalyco/tap/opencode"');
    // An API receipt cannot authenticate a different binary artifact.
    await f.file(
      "Caskroom/codex/.metadata/INSTALL_RECEIPT.json",
      JSON.stringify({
        loaded_from_api: true,
        source: {
          tap: "homebrew/cask",
          version: "0.159.0",
          path: "/cache/packages.jws.json",
        },
        uninstall_artifacts: [{ binary: ["other-bin"] }],
      })
    );
    expect(
      (await inspectInstallation({ ...f.status, path: f.bin }, f.home))
        .canUpdate
    ).toBe(false);
  });
  it("runs only the revalidated selected installation and refreshes launcher versions", async () => {
    const f = await fixture();
    vi.spyOn(os, "homedir").mockReturnValue(f.home);
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runner = vi.fn(async () => {
      await waiting;
      await f.file(
        "lib/node_modules/@openai/codex/bin/codex.js",
        "#!/usr/bin/env node\nconsole.log('codex-cli 9.9.9');\n"
      );
      return { exitCode: 0, stdout: "Updated", stderr: "" };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: "9.9.9" })))
    );
    const first = updateEngine(
      "codex",
      { codex: f.bin, claude: "/no-claude", opencode: "/no-opencode" },
      runner
    );
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    await expect(
      updateEngine(
        "codex",
        { codex: f.bin, claude: "/no-claude", opencode: "/no-opencode" },
        runner
      )
    ).rejects.toThrow("already running");
    finish();
    expect(await first).toMatchObject({
      success: true,
      output: "Updated",
      engine: { version: "9.9.9" },
    });
    const failure = await updateEngine(
      "codex",
      { codex: f.bin, claude: "/no-claude", opencode: "/no-opencode" },
      async () => ({
        exitCode: 1,
        stdout: "failed",
        stderr: "Denied",
      })
    );
    expect(failure).toMatchObject({ success: false, output: "failed\nDenied" });
  });
});
describe("latest metadata", () => {
  it("returns immediately, deduplicates in flight and caches npm/formula/cask versions", async () => {
    let resolve!: (value: Response) => void;
    let now = 0;
    const fetcher = vi.fn(
      () =>
        new Promise<Response>((r) => {
          resolve = r;
        })
    );
    const cache = new LatestVersions(fetcher, () => now);
    expect(cache.get("npm:@openai/codex")).toEqual({
      latestVersion: null,
      latestPending: true,
    });
    cache.get("npm:@openai/codex");
    expect(fetcher).toHaveBeenCalledOnce();
    resolve(new Response(JSON.stringify({ version: "3.0.0" })));
    await vi.waitFor(() =>
      expect(cache.get("npm:@openai/codex").latestVersion).toBe("3.0.0")
    );
    expect(fetcher).toHaveBeenCalledOnce();
    now = 4 * 60 * 60_000;
    cache.get("npm:@openai/codex");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const brewFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ version: "4.0.0", versions: { stable: "5.0.0" } })
        )
    );
    const brew = new LatestVersions(brewFetch);
    brew.get("formula:codex");
    brew.get("cask:codex");
    await vi.waitFor(() => {
      expect(brew.get("formula:codex").latestVersion).toBe("5.0.0");
      expect(brew.get("cask:codex").latestVersion).toBe("4.0.0");
    });
  });
  it("reads the official agy platform manifest", async () => {
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ version: "1.5.21" }))
    );
    const versions = new LatestVersions(fetcher);
    versions.get("agy:darwin_arm64");
    await vi.waitFor(() =>
      expect(versions.get("agy:darwin_arm64").latestVersion).toBe("1.5.21")
    );
    expect(fetcher).toHaveBeenCalledWith(
      "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json",
      expect.anything()
    );
  });
  it("uses bounded asynchronous brew info for third-party formula metadata", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("Must not query core registry");
    });
    const runner = vi.fn(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        formulae: [
          {
            full_name: "anomalyco/tap/opencode",
            versions: { stable: "1.18.32" },
          },
        ],
      }),
      stderr: "",
    }));
    const cache = new LatestVersions(fetcher, Date.now, runner);
    const key = `brew:${JSON.stringify({ executable: "/brew/bin/brew", name: "anomalyco/tap/opencode" })}`;
    expect(cache.get(key)).toEqual({
      latestVersion: null,
      latestPending: true,
    });
    cache.get(key);
    await vi.waitFor(() =>
      expect(cache.get(key).latestVersion).toBe("1.18.32")
    );
    expect(runner).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledWith(
      "/brew/bin/brew",
      ["info", "--json=v2", "--formula", "anomalyco/tap/opencode"],
      expect.objectContaining({ timeoutMs: 8000 })
    );
    expect(fetcher).not.toHaveBeenCalled();
    const failed = new LatestVersions(fetcher, Date.now, async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Failed",
    }));
    failed.get(key);
    await vi.waitFor(() =>
      expect(failed.get(key)).toEqual({
        latestVersion: null,
        latestPending: false,
      })
    );
  });
  it("returns unknown on failed lookup without retry storms", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("Offline");
    });
    const cache = new LatestVersions(fetcher);
    cache.get("npm:opencode-ai");
    await vi.waitFor(() =>
      expect(cache.get("npm:opencode-ai")).toEqual({
        latestVersion: null,
        latestPending: false,
      })
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
