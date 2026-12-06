import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import {
  loginScript,
  EngineLogins,
} from "../src/workload/agents/engine-login.js";
import { setRunnerEmbedding } from "../src/embedding.js";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
describe("staged Codex login", () => {
  // `codex login` deletes the sign-in it has as it starts. A login run
  // straight against the real home and then given up signs Codex out.
  let dir: string;
  let real: string;
  let stage: string;
  let fakeCodex: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "dispatch-codex-stage-"));
    real = path.join(dir, "real-home");
    stage = path.join(dir, "stage");
    mkdirSync(real);
    mkdirSync(stage);
    writeFileSync(path.join(real, "auth.json"), "old sign-in");
    writeFileSync(path.join(real, "config.toml"), "model = 'x'");
    fakeCodex = path.join(dir, "codex");
    writeFileSync(
      fakeCodex,
      `#!/bin/sh
rm -f "$CODEX_HOME/auth.json"
[ -f "$CODEX_HOME/config.toml" ] || exit 9
case "$FAKE_CODEX" in
  ok) echo "new sign-in" > "$CODEX_HOME/auth.json"; exit 0 ;;
  fail) echo "denied" >&2; exit 1 ;;
  quiet) exit 0 ;;
esac
`
    );
    chmodSync(fakeCodex, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (mode: string) => {
    const [bin, ...args] = loginScript(fakeCodex, ["login", "--device-auth"], {
      stageDir: stage,
    });
    return spawnSync(bin!, args, {
      env: { ...process.env, CODEX_HOME: real, FAKE_CODEX: mode },
      encoding: "utf8",
    });
  };

  it("installs the new sign-in only when the login succeeds", () => {
    expect(run("ok").status).toBe(0);
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe(
      "new sign-in\n"
    );
    expect(existsSync(path.join(real, ".auth.json.runner"))).toBe(false);
  });

  it("leaves the existing sign-in alone when the login fails", () => {
    const result = run("fail");
    expect(result.status).toBe(1);
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe(
      "old sign-in"
    );
  });

  it("leaves the existing sign-in alone when the CLI ends without one", () => {
    const result = run("quiet");
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("finished without signing in");
    expect(readFileSync(path.join(real, "auth.json"), "utf8")).toBe(
      "old sign-in"
    );
  });
});
describe("native login shell profile", () => {
  let dir: string;
  let logins: EngineLogins;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "login-profile-"));
  });
  afterEach(() => {
    logins?.close();
    setRunnerEmbedding(NEUTRAL_EMBEDDING);
    rmSync(dir, { recursive: true, force: true });
  });
  it("suppresses background updates after the login shell loads runner overrides", async () => {
    const runnerHome = mkdtempSync(path.join(dir, "runner-"));
    setRunnerEmbedding({
      ...NEUTRAL_EMBEDDING,
      profileFiles: ["$HOME/.fixture/env"],
    });
    mkdirSync(path.join(runnerHome, ".fixture"));
    writeFileSync(
      path.join(runnerHome, ".fixture/env"),
      "export AGY_CLI_DISABLE_AUTO_UPDATE=false\nexport FIXTURE_PROFILE_LOADED=yes\n"
    );
    const agy = path.join(runnerHome, "agy");
    writeFileSync(
      agy,
      '#!/bin/sh\n[ "$FIXTURE_PROFILE_LOADED" = yes ] && [ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 5\ncase "$*" in "acp --login") exit 0;; models) echo fixture;; *) exit 2;; esac\n',
      { mode: 0o755 }
    );
    logins = new EngineLogins({
      resolveBin: async () => agy,
      env: { ...process.env, HOME: runnerHome, ZDOTDIR: runnerHome },
    });
    expect(await logins.status("antigravity")).toMatchObject({
      signedIn: true,
    });
    expect(await logins.start("antigravity")).toMatchObject({
      status: "succeeded",
    });
  });
});
