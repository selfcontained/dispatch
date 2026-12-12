import * as childProcess from "node:child_process";
import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  localEngineWorkload,
  EngineRunnerExecutor as ActualEngineRunnerExecutor,
} from "../src/workload/agents/remote/engine-runner-executor.js";

let disposeFixtureProcesses: ReturnType<typeof installJsFixtureProcesses>;
beforeAll(() => {
  disposeFixtureProcesses = installJsFixtureProcesses();
});
afterAll(() => disposeFixtureProcesses());

// Existing legacy tests inject a manual/detected plan; the persistent workload
// process is exercised separately without a real privilege drop or engine.
class EngineRunnerExecutor extends ActualEngineRunnerExecutor {
  constructor(
    config: ConstructorParameters<typeof ActualEngineRunnerExecutor>[0]
  ) {
    let executor: ActualEngineRunnerExecutor;
    super({
      ...config,
      hostCall:
        config.hostCall ??
        (async (op, request) => {
          if (op !== "engine.status")
            throw new Error(`Unexpected fixture host call ${op}`);
          return {
            engines: await Promise.all(
              Object.entries(config.engines).map(async ([engine, cfg]) => {
                const bin = await executor.resolveBin(engine as any);
                return {
                  id: engine,
                  update: {
                    canUpdate: Boolean(cfg?.update && bin === cfg.bin),
                    reason: "Fixture manual update",
                  },
                };
              })
            ),
          } as never;
        }),
    });
    executor = this;
  }
}

async function settleLogin(
  executor: ActualEngineRunnerExecutor,
  id: string,
  action: () => unknown
) {
  const logins = Reflect.get(Reflect.get(executor, "workload"), "logins") as {
    finish: (...args: unknown[]) => void;
  };
  const finished = Promise.withResolvers<void>();
  const original = logins.finish;
  const spy = vi.spyOn(logins, "finish").mockImplementation(function (
    this: typeof logins,
    ...args: unknown[]
  ) {
    original.apply(this, args);
    const entry = args[0] as { view: { id: string } };
    if (entry.view.id === id) finished.resolve();
  });
  try {
    await action();
    await finished.promise;
    return await executor.callHost("engine.login.status", { loginId: id });
  } finally {
    spy.mockRestore();
  }
}

// No real `setpriv` in CI; the executor's `wrap` seam is exercised with a
// pass-through that proves the production code *calls* it for every spawn,
// without needing real privilege-drop capabilities on the test machine.
const passthroughWrap = (bin: string, args: string[]) => ({ bin, args });

describe("EngineRunnerExecutor", () => {
  let dir: string;
  let fake: string;
  let executor: EngineRunnerExecutor | null;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "dispatch-engine-runner-"));
    fake = path.join(dir, "fake-cli.mjs");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const mode = process.env.FAKE_ENGINE_MODE || "";
const args = process.argv.slice(2).join(" ");
if (args === "--version") {
  console.log(mode === "updated" ? "2.0.0 (Fake)" : "1.0.0 (Fake)");
  process.exit(0);
} else if (args === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: true, email: "me@example.com" }));
} else if (args === "install") {
  process.exit(mode === "fail-install" ? 1 : 0);
} else if (args === "update") {
  process.exit(mode === "fail-update" ? 1 : 0);
} else {
  process.exit(2);
}
`
    );
    chmodSync(fake, 0o755);
  });

  const makeExitCode = (dir: string, code: number) => {
    const file = path.join(dir, `fake-exit-${code}.mjs`);
    writeFileSync(file, `#!/usr/bin/env node\nprocess.exit(${code});\n`);
    chmodSync(file, 0o755);
    return file;
  };

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => executor?.close());

  it.each(["claude", "codex"] as const)(
    "resolves a bare %s CLI name before cold catalog discovery",
    async (engine) => {
      const worker =
        await import("../src/workload/agents/remote/engine-capability-worker.js");
      const read = vi
        .spyOn(worker, "readCatalog")
        .mockResolvedValue({ models: [], defaultModel: null });
      const port = localEngineWorkload(
        { [engine]: path.basename(fake) },
        { env: { HOME: dir, PATH: dir } }
      );
      try {
        await port.models({ engine });
        expect(read).toHaveBeenCalledWith(
          engine,
          expect.objectContaining({ [`${engine}Bin`]: fake }),
          undefined
        );
      } finally {
        read.mockRestore();
        port.close();
      }
    }
  );

  it("disables Antigravity auto-update while probing its version", async () => {
    const cli = path.join(dir, "fake-agy.mjs");
    writeFileSync(
      cli,
      `#!/usr/bin/env node
if (process.argv[2] !== "--version" || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") process.exit(1);
console.log("1.4.0");
`,
      { mode: 0o755 }
    );
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: { ...process.env, HOME: dir, AGY_CLI_DISABLE_AUTO_UPDATE: "false" },
      wrap: passthroughWrap,
      engines: { antigravity: { bin: cli } },
    });
    const { entries } = await executor.callHost("engine.list", {
      refresh: false,
      include: ["version"],
    });
    const expected = {
      installed: true,
      compatibilityError: expect.stringContaining("1.5.0"),
    };
    expect(entries.find(({ id }) => id === "antigravity")).toMatchObject(
      expected
    );
    const local = localEngineWorkload(
      {
        claude: path.join(dir, "missing-claude"),
        codex: path.join(dir, "missing-codex"),
        opencode: path.join(dir, "missing-opencode"),
        antigravity: cli,
      },
      { env: { ...process.env, HOME: dir } }
    );
    try {
      expect(
        (await local.list({ include: ["version"] })).entries.find(
          ({ id }) => id === "antigravity"
        )
      ).toMatchObject(expected);
    } finally {
      local.close();
    }
  });

  it("discovers an executable shared Claude only for the default managed path", async () => {
    const managed = path.join(dir, ".local", "bin", "claude");
    const custom = path.join(dir, "custom-claude");
    const shared = "/usr/local/bin/claude";
    let accessible = true;
    const install = { executable: "npm", args: [] };
    const config = {
      uid: 1000,
      gid: 1000,
      env: {
        ...process.env,
        HOME: dir,
        PATH: `/usr/local/bin:${process.env.PATH ?? ""}`,
      },
      wrap: (bin: string, args: string[]) => {
        if (accessible && bin === "/bin/sh")
          return {
            bin,
            args: args.map((arg) => (arg === shared ? fake : arg)),
          };
        return {
          bin: bin === shared && accessible ? fake : "/nonexistent",
          args,
        };
      },
    };
    executor = new EngineRunnerExecutor({
      ...config,
      engines: { claude: { bin: managed, install, update: install } },
    });
    expect(await executor.resolveBin("claude")).toBe(shared);
    expect(
      (await executor.inventory()).find((entry) => entry.id === "claude")
    ).toMatchObject({
      installed: true,
      signedIn: true,
      actions: ["login", "login_cancel"],
    });
    accessible = false;
    expect(await executor.resolveBin("claude")).toBe(managed);
    expect(
      (await executor.inventory()).find((entry) => entry.id === "claude")
    ).toMatchObject({
      installed: false,
      issue: "install-unavailable",
      detail: "Installer executable not found",
    });
    accessible = true;
    const pinned = new EngineRunnerExecutor({
      ...config,
      engines: { claude: { bin: custom, install } },
    });
    expect(await pinned.resolveBin("claude")).toBe(custom);
    expect(
      (await pinned.inventory()).find((entry) => entry.id === "claude")
        ?.installed
    ).toBe(false);
  });

  it("reports an installed engine's version and sign-in status", async () => {
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: { claude: { bin: fake } },
    });
    const inventory = await executor.inventory();
    const claude = inventory.find((entry) => entry.id === "claude")!;
    expect(claude.installed).toBe(true);
    expect(claude.version).toBe("1.0.0");
    expect(claude.signedIn).toBe(true);
    expect(claude.detail).toBe("me@example.com");
    expect(claude.actions).toEqual(["login", "login_cancel"]);

    const codex = inventory.find((entry) => entry.id === "codex")!;
    expect(codex.installed).toBe(false);
    expect(codex.signedIn).toBeNull();
    expect(codex.actions).toEqual([]);
  });

  it("reports not installed when a configured launch path doesn't actually exist yet", async () => {
    // A fresh runner's runner.json names every engine's enforced launch
    // path before any of them have been installed — the configured path
    // string is not evidence of installation.
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: {
        claude: {
          bin: path.join(dir, "does-not-exist"),
          install: { executable: fake, args: ["install"] },
        },
      },
    });
    const inventory = await executor.inventory();
    const claude = inventory.find((entry) => entry.id === "claude")!;
    expect(claude.installed).toBe(false);
    expect(claude.version).toBeNull();
    expect(claude.signedIn).toBeNull();
    expect(claude.actions).toEqual(["install"]);
  });

  it("never reports raw CLI output as a version", async () => {
    const chatty = path.join(dir, "fake-chatty.mjs");
    writeFileSync(
      chatty,
      `#!/usr/bin/env node\nconsole.log("not a version string, just chatter");\nprocess.exit(0);\n`
    );
    chmodSync(chatty, 0o755);
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: { claude: { bin: chatty } },
    });
    const inventory = await executor.inventory();
    const claude = inventory.find((entry) => entry.id === "claude")!;
    expect(claude.installed).toBe(true);
    expect(claude.version).toBeNull();
  });

  it("flags install-unavailable and withholds the action when the installer's own executable is missing", async () => {
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: {
        codex: {
          bin: null,
          install: {
            executable: path.join(dir, "no-such-npm"),
            args: ["install", "-g"],
          },
        },
      },
    });
    const inventory = await executor.inventory();
    const codex = inventory.find((entry) => entry.id === "codex")!;
    expect(codex.installed).toBe(false);
    expect(codex.actions).toEqual([]);
    expect(codex.issue).toBe("install-unavailable");
  });

  it("offers install only when a managed install command is configured", async () => {
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: {
        codex: { bin: null, install: { executable: fake, args: ["install"] } },
      },
    });
    const inventory = await executor.inventory();
    expect(inventory.find((entry) => entry.id === "codex")?.actions).toEqual([
      "install",
    ]);
  });

  it("treats a setpriv-started but command-not-found installer as unusable (exit 127)", async () => {
    const exit127 = makeExitCode(dir, 127);
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: {
        codex: { bin: null, install: { executable: exit127, args: [] } },
      },
    });
    const inventory = await executor.inventory();
    const codex = inventory.find((entry) => entry.id === "codex")!;
    expect(codex.actions).toEqual([]);
    expect(codex.issue).toBe("install-unavailable");
  });

  it("stages a Codex device sign-in under the workload's own home, never the supervisor's", async () => {
    const workloadHome = mkdtempSync(
      path.join(os.tmpdir(), "dispatch-workload-home-")
    );
    const codexFake = path.join(dir, "fake-codex.mjs");
    writeFileSync(
      codexFake,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2).join(" ");
if (args === "login --device-auth") {
  process.stdout.write("Open: https://auth.openai.com/codex/device\\nEnter code: ABCD-1234\\n");
  await new Promise(resolve=>process.once("fixture:authorize",resolve));
  writeFileSync(process.env.CODEX_HOME + "/auth.json", "{}");
  process.exit(0);
} else if (args === "login status") {
  console.log("Logged in using ChatGPT");
} else {
  process.exit(2);
}
`
    );
    chmodSync(codexFake, 0o755);
    // Chowning the stage dir to the process's own uid/gid is always
    // permitted (no root needed), so this exercises the real
    // createStageDir/chown code path rather than a mocked seam.
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    // vitest.config.ts pins CODEX_HOME for the whole suite so no test
    // ever touches the real ~/.codex; a real runner's env never sets it,
    // so this test must clear it to exercise the actual $HOME/.codex
    // fallback the staged login script falls back to.
    const { CODEX_HOME: _pinned, ...envWithoutCodexHome } = process.env;
    executor = new EngineRunnerExecutor({
      uid,
      gid,
      env: { ...envWithoutCodexHome, HOME: workloadHome },
      wrap: passthroughWrap,
      engines: { codex: { bin: codexFake } },
    });
    const started = await executor.callHost("engine.login.start", {
      requestId: "test",
      restart: false,
      engine: "codex",
    });
    expect(started.status).toBe("waiting");
    expect(started.userCode).toBe("ABCD-1234");

    const status = await settleLogin(executor, started.id, () => {
      const child = disposeFixtureProcesses
        .children()
        .reverse()
        .find((child) => child.exitCode === null && "fixtureSignal" in child);
      (
        child as unknown as { fixtureSignal: (event: string) => void }
      ).fixtureSignal("fixture:authorize");
    });
    expect(status.status).toBe("succeeded");
    // The final credential landed under the workload home we configured
    // — proof the staged script's $HOME-derived path actually resolved
    // to it, not to this (real) process's own home. This machine's real
    // ~/.codex may already contain unrelated files from ordinary local
    // use, so the isolation proof is "it wrote here", not "it didn't
    // write there" against that uncontrolled real directory.
    expect(existsSync(path.join(workloadHome, ".codex", "auth.json"))).toBe(
      true
    );
    rmSync(workloadHome, { recursive: true, force: true });
  });

  it("runs sign-in through the same EngineLogins flow, wrapped", async () => {
    const loginFake = path.join(dir, "fake-login.mjs");
    writeFileSync(
      loginFake,
      `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
if (args === "auth login") {
  process.stdout.write("Visit: https://claude.com/cai/oauth/authorize?code=1\\nPaste code here if prompted > ");
  process.stdin.once("data", (chunk) => {
    process.exit(chunk.toString().trim() === "good" ? 0 : 1);
  });
} else if (args === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: true, email: "me@example.com" }));
} else {
  process.exit(2);
}
`
    );
    chmodSync(loginFake, 0o755);
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: { claude: { bin: loginFake } },
    });
    const started = await executor.callHost("engine.login.start", {
      requestId: "test",
      restart: false,
      engine: "claude",
    });
    expect(started.status).toBe("waiting");
    expect(started.url).toContain("https://claude.com");
    const submitted = await executor.callHost("engine.login.submit", {
      loginId: started.id,
      code: "good",
    });
    expect(submitted.id).toBe(started.id);
  });

  it("runs every sign-in process as the workload account", async () => {
    // A fixture CLI behind the workload wrap: the wrap stands in for the
    // setpriv drop and records each process it starts.
    const workloadHome = mkdtempSync(
      path.join(os.tmpdir(), "dispatch-workload-home-")
    );
    const loginFake = path.join(dir, "fake-workload-login.mjs");
    writeFileSync(
      loginFake,
      `#!/usr/bin/env node
const args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("2.0.0");
else if (args === "auth status --json") console.log(JSON.stringify({ loggedIn: process.env.HOME === ${JSON.stringify(workloadHome)}, email: "workload@example.com" }));
else if (args === "auth login") {
  console.log("Visit: https://claude.com/cai/oauth/authorize?state=x");
  process.stdin.once("data", () => process.exit(0));
} else process.exit(2);
`
    );
    chmodSync(loginFake, 0o755);
    const wrapped: string[][] = [];
    executor = new EngineRunnerExecutor({
      uid: 1234,
      gid: 5678,
      env: { PATH: process.env.PATH, HOME: workloadHome },
      wrap: (bin, args) => {
        wrapped.push([bin, ...args]);
        return { bin, args };
      },
      engines: { claude: { bin: loginFake } },
    });
    const started = await executor.callHost("engine.login.start", {
      requestId: "test",
      restart: false,
      engine: "claude",
    });
    expect(started.status).toBe("waiting");
    const done = await settleLogin(executor, started.id, () =>
      executor!.callHost("engine.login.submit", {
        loginId: started.id,
        code: "good",
      })
    );
    // Signed in as the workload: the status check ran with its HOME.
    expect(done.detail).toBe("workload@example.com");
    // The login itself and its status check both went through the wrap.
    expect(
      wrapped.some((argv) => argv[0] === "/bin/sh" && argv.includes("login"))
    ).toBe(true);
    expect(
      wrapped.some(
        (argv) =>
          argv[0] === "/bin/sh" &&
          argv.slice(-3).join(" ") === "auth status --json"
      )
    ).toBe(true);
    rmSync(workloadHome, { recursive: true, force: true });
  });

  it("refuses sign-in for an engine with no login flow", async () => {
    executor = new EngineRunnerExecutor({
      uid: 1000,
      gid: 1000,
      env: process.env,
      wrap: passthroughWrap,
      engines: { opencode: { bin: fake } },
    });
    await expect(
      executor.callHost("engine.login.start", {
        engine: "opencode",
        requestId: "test",
        restart: false,
      })
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
