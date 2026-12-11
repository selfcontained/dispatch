import { EventEmitter, once } from "node:events";
import { installJsFixtureProcesses } from "./helpers/js-fixture-process.js";
import { setRunnerEmbedding } from "../src/embedding.js";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  EngineLogins,
  loginScript,
  parseLoginOutput,
} from "../src/workload/agents/engine-login.js";
const CLAUDE_OUTPUT = `Opening browser to sign in…
If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz
Paste code here if prompted > `;

const AGY_URL =
  "https://accounts.google.com/o/oauth2/auth?state=test&client_id=test";
const AGY_OUTPUT = `Open this URL to sign in:\n${AGY_URL}\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\n`;

const CODEX_OUTPUT = `\x1b[1mWelcome to Codex\x1b[0m

1. Open this link in your browser and sign in to your account
   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m

2. Enter this one-time code (expires in 15 minutes)
   \x1b[94mR7CN-6RVWW\x1b[0m
`;

describe("parseLoginOutput", () => {
  it("only publishes a complete Google link from the Antigravity CLI", () => {
    expect(
      parseLoginOutput(
        "antigravity",
        AGY_OUTPUT.slice(0, AGY_OUTPUT.indexOf("&client_id"))
      )
    ).toBeNull();
    expect(parseLoginOutput("antigravity", AGY_OUTPUT)).toEqual({
      url: AGY_URL,
    });
    expect(
      parseLoginOutput(
        "antigravity",
        AGY_OUTPUT.replace(
          "accounts.google.com",
          "accounts.google.com.example.org"
        )
      )
    ).toBeNull();
  });

  it("reads Claude's link", () => {
    expect(parseLoginOutput("claude", CLAUDE_OUTPUT)).toEqual({
      url: "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz",
    });
  });

  it("waits for Codex's code after its link", () => {
    expect(parseLoginOutput("codex", CODEX_OUTPUT.split("2.")[0]!)).toBeNull();
    expect(parseLoginOutput("codex", CODEX_OUTPUT)).toEqual({
      url: "https://auth.openai.com/codex/device",
      userCode: "R7CN-6RVWW",
    });
  });

  it("finds nothing before the link", () => {
    expect(
      parseLoginOutput("claude", "Opening browser to sign in…")
    ).toBeNull();
  });
});

describe("EngineLogins", () => {
  let disposeProcesses: () => void;
  const changes = new EventEmitter();
  const spawns = new EventEmitter();
  let restoreFinish: () => void;
  beforeAll(() => {
    disposeProcesses = installJsFixtureProcesses({
      spawn: () => {
        queueMicrotask(() => spawns.emit("spawn"));
      },
    });
    const prototype = EngineLogins.prototype as unknown as {
      finish: (...args: unknown[]) => unknown;
    };
    const finish = prototype.finish;
    const spy = vi.spyOn(prototype, "finish").mockImplementation(function (
      this: EngineLogins,
      ...args: unknown[]
    ) {
      const result = finish.apply(this, args);
      changes.emit("change");
      return result;
    });
    restoreFinish = () => spy.mockRestore();
  });
  afterAll(() => {
    disposeProcesses();
    restoreFinish();
  });
  let dir: string;
  let fake: string;
  let logins: EngineLogins;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "dispatch-engine-login-"));
    fake = path.join(dir, "fake-cli.mjs");
    // A stand-in CLI: `auth login` prints Claude's link and takes a code on
    // stdin ("good" signs in, anything else fails); `login --device-auth`
    // prints Codex's link and code and signs in on its own; the status
    // commands report the account.
    writeFileSync(
      fake,
      `
const mode = process.env.FAKE_LOGIN_MODE;
const args = process.argv.slice(2).join(" ");
if (mode === "fail") {
  console.error("Error: could not reach the sign-in service");
  process.exit(1);
} else if (mode === "slow-link") {
  setTimeout(()=>process.stdout.write(${JSON.stringify(CLAUDE_OUTPUT)}),400);
  process.stdin.resume();
} else if (mode === "silent") {
  process.stdin.resume();
} else if (mode === "reject-with-link") {
  process.stdout.write(${JSON.stringify(CLAUDE_OUTPUT)});
  process.stdin.once("data", () => {
    console.error("Invalid code for https://claude.com/cai/oauth/authorize?state=secret");
    process.exit(1);
  });
} else if (args === "models") {
  if (mode === "unsigned") {console.error("Please sign in to view available models.");process.exit(1);}
  if (mode === "already-signed-in") await new Promise(resolve => setTimeout(resolve, 900));
  console.log("gemini-4-hydrogen");
} else if (args === "acp --login") {
  if (mode === "already-signed-in") process.exit(0);
  process.stdout.write(${JSON.stringify(AGY_OUTPUT)});
  process.stdin.once("data", chunk => {
    if (chunk.toString().trim() === "good") process.exit(0);
    console.error("Rejected: " + chunk); process.exit(1);
  });
} else if (args === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: true, email: "me@example.com" }));
} else if (args === "login status") {
  console.log("Logged in using ChatGPT");
} else if (args === "auth login") {
  process.stdout.write(${JSON.stringify(CLAUDE_OUTPUT)});
  process.stdin.once("data", (chunk) => {
    if (chunk.toString().trim() === "good") process.exit(0);
    console.error("OAuth error: invalid code");
    process.exit(1);
  });
} else if (args === "login --device-auth") {
  process.stdout.write(${JSON.stringify(CODEX_OUTPUT)});
  process.stdin.once("data",()=>process.exit(0));
} else {
  process.exit(2);
}
`
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    logins?.close();
    vi.useRealTimers();
    setRunnerEmbedding(NEUTRAL_EMBEDDING);
  });

  const make = (
    bin: string | null = "fake",
    opts: { mode?: string; linkTimeoutMs?: number } = {}
  ) =>
    new EngineLogins({
      resolveBin: async () => bin,
      command: (_bin, args) => ({
        bin: process.execPath,
        args: [fake, ...args],
      }),
      env: { ...process.env, FAKE_LOGIN_MODE: opts.mode ?? "" },
      ...(opts.linkTimeoutMs ? { linkTimeoutMs: opts.linkTimeoutMs } : {}),
    });

  const until = (check: () => boolean) =>
    new Promise<void>((resolve) => {
      const changed = () => {
        if (check()) {
          changes.off("change", changed);
          resolve();
        }
      };
      changes.on("change", changed);
      changed();
    });
  const clockedStart = async (
    engine: "claude" | "antigravity",
    milliseconds: number
  ) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const spawned = once(spawns, "spawn");
    const pending = logins.start(engine);
    await spawned;
    await vi.advanceTimersByTimeAsync(milliseconds);
    return pending;
  };

  it.each([
    ["good", "succeeded"],
    ["private-example-code", "failed"],
  ])("settles a Google code exchange as %s / %s", async (code, status) => {
    logins = make();
    const login = await logins.start("antigravity");
    expect(login).toMatchObject({
      status: "waiting",
      url: AGY_URL,
      needsCode: true,
    });
    expect(logins.submitCode(login.id, code)?.status).toBe("verifying");
    await until(() => logins.get(login.id)?.status === status);
    expect(logins.get(login.id)?.url).toBeUndefined();
    expect(JSON.stringify(logins.get(login.id))).not.toContain(code);
  });

  it.each([
    ["", true],
    ["unsigned", false],
    ["fail", null],
  ] as const)(
    "reads Antigravity status from the account model listing (%s)",
    async (mode, signedIn) => {
      logins = make("fake", { mode });
      expect(await logins.status("antigravity")).toMatchObject({
        installed: true,
        signedIn,
      });
    }
  );

  it("includes the signed-in Antigravity email from the status-line probe", async () => {
    const fake = make("fake");
    const withProbe = new EngineLogins({
      resolveBin: (
        fake as unknown as {
          deps: { resolveBin: () => Promise<string | null> };
        }
      ).deps.resolveBin,
      command: (
        fake as unknown as {
          deps: {
            command: (
              b: string,
              a: string[]
            ) => { bin: string; args: string[] };
          };
        }
      ).deps.command,
      probeAntigravity: async () => ({
        email: "person@example.com",
        planTier: "Antigravity Starter Quota",
        agentState: "initializing",
        quota: {},
      }),
    });
    expect(await withProbe.status("antigravity")).toEqual({
      engine: "antigravity",
      installed: true,
      signedIn: true,
      detail: "person@example.com",
    });
  });

  it("skips probing when Antigravity is disabled, reuses cached plan status, and caches repeated status checks", async () => {
    let clock = 1_000_000;
    let enabled = false;
    let sharedStatus: {
      email: string | null;
      planTier: string | null;
      agentState: string | null;
      quota: Record<
        string,
        { remainingFraction: number; resetsAt: string | null }
      >;
    } | null = null;
    const probe = vi.fn(async () => ({
      email: "probed@example.com",
      planTier: "Pro",
      agentState: "initializing",
      quota: {},
    }));
    const command = vi.fn((bin: string, args: string[]) => ({
      bin: process.execPath,
      args: [fake, ...args],
    }));

    const cachedLogins = new EngineLogins({
      resolveBin: async () => "fake",
      command,
      env: { ...process.env, FAKE_LOGIN_MODE: "" },
      now: () => clock,
      isEnabled: () => enabled,
      cachedAntigravityStatus: () => sharedStatus,
      probeAntigravity: probe,
      statusCacheMs: 15 * 60_000,
    });

    // Disabled in Settings: never spawns agy or calls probe.
    expect(await cachedLogins.status("antigravity")).toEqual({
      engine: "antigravity",
      installed: true,
      disabled: true,
      signedIn: null,
    });
    expect(command).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();

    // Enabled with cached statusline from providerPlans: reuses email without spawning.
    enabled = true;
    sharedStatus = {
      email: "shared@example.com",
      planTier: "Pro",
      agentState: "initializing",
      quota: {},
    };
    expect(await cachedLogins.status("antigravity")).toEqual({
      engine: "antigravity",
      installed: true,
      signedIn: true,
      detail: "shared@example.com",
    });
    expect(command).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();

    // Without shared status, probes once and caches for 15 minutes across repeated loads.
    sharedStatus = null;
    expect(await cachedLogins.status("antigravity", { force: true })).toEqual({
      engine: "antigravity",
      installed: true,
      signedIn: true,
      detail: "probed@example.com",
    });
    expect(probe).toHaveBeenCalledTimes(1);

    clock += 10 * 60_000;
    await cachedLogins.status("antigravity");
    await cachedLogins.status("antigravity");
    expect(probe).toHaveBeenCalledTimes(1);

    // Past 15m TTL, probes again once.
    clock += 6 * 60_000;
    await cachedLogins.status("antigravity");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("asks agy instead of trusting a status line that is still authenticating", async () => {
    const probe = vi.fn(async () => ({
      email: "probed@example.com",
      planTier: "Pro",
      agentState: "initializing",
      quota: {},
    }));
    const command = vi.fn((bin: string, args: string[]) => ({
      bin: process.execPath,
      args: [fake, ...args],
    }));
    const startingLogins = new EngineLogins({
      resolveBin: async () => "fake",
      command,
      env: { ...process.env, FAKE_LOGIN_MODE: "" },
      cachedAntigravityStatus: () => ({
        email: null,
        planTier: null,
        agentState: "authenticating",
        quota: {},
      }),
      probeAntigravity: probe,
    });
    expect(await startingLogins.status("antigravity")).toEqual({
      engine: "antigravity",
      installed: true,
      signedIn: true,
      detail: "probed@example.com",
    });
    expect(command).toHaveBeenCalledWith("fake", ["models"], {
      engine: "antigravity",
    });
  });

  it("confirms an already signed-in Antigravity CLI that exits before printing a link", async () => {
    logins = make("fake", { mode: "already-signed-in", linkTimeoutMs: 600 });
    expect(await clockedStart("antigravity", 900)).toMatchObject({
      status: "succeeded",
    });
  });

  it("pushes all lifecycle transitions and replays the current state without status calls", async () => {
    logins = make();
    const seen: string[] = [];
    const off = logins.subscribe((login) => seen.push(login.status));
    const login = await logins.start("claude");
    expect(seen).toEqual(["starting", "waiting"]);
    let stopDone = () => {};
    const done = new Promise<void>((resolve) => {
      stopDone = logins.subscribe((view) => {
        if (view.id === login.id && view.status === "succeeded") resolve();
      });
    });
    logins.submitCode(login.id, "good");
    await done;
    stopDone();
    expect(seen).toEqual(["starting", "waiting", "verifying", "succeeded"]);
    const replay = vi.fn();
    const stopReplay = logins.subscribe(replay);
    expect(replay).toHaveBeenCalledWith(
      expect.objectContaining({ id: login.id, status: "succeeded" })
    );
    stopReplay();
    const restarted = await logins.start("claude");
    logins.cancel(restarted.id);
    expect(seen.slice(-3)).toEqual(["starting", "waiting", "cancelled"]);
    off();
  });

  it("signs Claude in with the code from the sign-in page", async () => {
    logins = make();
    const login = await logins.start("claude");
    expect(login).toMatchObject({
      status: "waiting",
      needsCode: true,
      url: expect.stringContaining("https://claude.com/cai/oauth/authorize"),
    });
    expect(logins.submitCode(login.id, "  good \n")?.status).toBe("verifying");
    await until(() => logins.get(login.id)?.status === "succeeded");
    const done = logins.get(login.id)!;
    expect(done.detail).toBe("me@example.com");
    expect(done.url).toBeUndefined();
  });

  it("reports a code the CLI rejects", async () => {
    logins = make();
    const login = await logins.start("claude");
    logins.submitCode(login.id, "bad");
    await until(() => logins.get(login.id)?.status === "failed");
    expect(logins.get(login.id)?.error).toBe("OAuth error: invalid code");
  });

  it("finishes Codex's device flow on its own", async () => {
    logins = make();
    const login = await logins.start("codex");
    expect(login).toMatchObject({
      status: "waiting",
      needsCode: false,
      url: "https://auth.openai.com/codex/device",
      userCode: "R7CN-6RVWW",
    });
    const entries = Reflect.get(logins, "entries") as Map<
      string,
      { child: { stdin: { write: (value: string) => void } } }
    >;
    entries.get(login.id)!.child.stdin.write("authorized\n");
    await until(() => logins.get(login.id)?.status === "succeeded");
    expect(logins.get(login.id)?.detail).toBe("ChatGPT");
  });

  it("joins the waiting login unless asked to start over", async () => {
    logins = make();
    const first = await logins.start("claude");
    expect((await logins.start("claude")).id).toBe(first.id);
    const fresh = await logins.start("claude", { restart: true });
    expect(fresh.id).not.toBe(first.id);
    expect(logins.get(first.id)?.status).toBe("cancelled");
  });

  it("starts one login for two asks at once", async () => {
    logins = make();
    const [a, b] = await Promise.all([
      logins.start("claude"),
      logins.start("claude"),
    ]);
    expect(b.id).toBe(a.id);
  });

  it("reports the engine's current login, then how it ended", async () => {
    logins = make();
    expect(logins.current("claude")).toBeNull();
    const login = await logins.start("claude");
    expect(logins.current("claude")).toMatchObject({
      id: login.id,
      status: "waiting",
      url: expect.any(String),
    });
    expect(logins.current("codex")).toBeNull();
    logins.cancel(login.id);
    const ended = logins.current("claude");
    expect(ended).toMatchObject({ id: login.id, status: "cancelled" });
    expect(ended?.finishedAt).toEqual(expect.any(String));
    expect(ended?.url).toBeUndefined();
  });

  it("cancels a login and drops its link", async () => {
    logins = make();
    const login = await logins.start("claude");
    expect(logins.cancel(login.id)).toMatchObject({ status: "cancelled" });
    expect(logins.get(login.id)?.url).toBeUndefined();
    expect(logins.submitCode(login.id, "good")?.status).toBe("cancelled");
  });

  it("fails at once when the CLI is not installed", async () => {
    logins = make(null);
    expect(await logins.start("codex")).toMatchObject({
      status: "failed",
      error: "Codex is not installed on this machine.",
    });
  });

  it("fails, with the CLI's own words, when it exits before printing a link", async () => {
    logins = make("fake", { mode: "fail" });
    expect(await logins.start("claude")).toMatchObject({
      status: "failed",
      error: "Error: could not reach the sign-in service",
    });
  });

  it("gives up on a CLI that never prints a link", async () => {
    logins = make("fake", { mode: "silent", linkTimeoutMs: 200 });
    const login = await clockedStart("claude", 200);
    expect(login).toMatchObject({
      status: "failed",
      error: expect.stringContaining("did not print a sign-in link"),
    });
  });

  it("fails before a delayed sign-in link arrives", async () => {
    logins = make("fake", { mode: "slow-link", linkTimeoutMs: 100 });
    expect(await clockedStart("claude", 100)).toMatchObject({
      engine: "claude",
      status: "failed",
      needsCode: true,
      error:
        "The CLI did not print a sign-in link. Run the login in a terminal on the machine running this runner.",
    });
  });

  it("never carries the link or code in a failure", async () => {
    logins = make("fake", { mode: "reject-with-link" });
    const login = await logins.start("claude");
    logins.submitCode(login.id, "bad");
    await until(() => logins.get(login.id)?.status === "failed");
    const failed = logins.get(login.id)!;
    expect(failed.url).toBeUndefined();
    expect(JSON.stringify(failed)).not.toContain("https://");
    expect(failed.error).toBe("The CLI exited with code 1.");
  });

  it("reads each engine's sign-in status", async () => {
    logins = make();
    expect(await logins.status("claude")).toEqual({
      engine: "claude",
      installed: true,
      signedIn: true,
      detail: "me@example.com",
    });
    expect(await logins.status("codex")).toMatchObject({ signedIn: true });
  });
});
