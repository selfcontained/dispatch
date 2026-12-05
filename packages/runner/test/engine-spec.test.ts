import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
import { useRunnerEmbedding } from "../src/use-embedding.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { engineSpecFor } from "../src/host/engine-spec.js";

// These existing advice assertions deliberately exercise the explicit product embedding.
beforeEach(() => useRunnerEmbedding(EMBEDDING));
afterEach(() => useRunnerEmbedding(NEUTRAL_EMBEDDING));

describe("engineSpecFor", () => {
  it.each([true, false])(
    "maps Antigravity Full Access %s to the native flag",
    (fullAccess) => {
      const spec = engineSpecFor(
        "antigravity",
        { claudeBin: "", codexBin: null, antigravityBin: "/bin/agy" },
        fullAccess
      );
      expect(spec.args).toEqual(
        fullAccess
          ? ["acp", "--process-per-session", "--dangerously-skip-permissions"]
          : ["acp", "--process-per-session"]
      );
      expect(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    }
  );

  it("runs native OpenCode ACP and routes approvals through Dispatch", () => {
    const bins = { claudeBin: "", codexBin: null, opencodeBin: "/x/opencode" };
    const spec = engineSpecFor("opencode", bins, false);
    expect(spec).toMatchObject({
      bin: "/x/opencode",
      args: ["acp"],
      guidanceDelivery: "instructions_file",
      fullAccess: { kind: "permission_request" },
    });
    expect(spec.env.OPENCODE_PERMISSION).toBeUndefined();
    expect(engineSpecFor("opencode", bins, true).fullAccess.kind).toBe(
      "permission_request"
    );
    expect(() =>
      engineSpecFor("opencode", { ...bins, opencodeBin: null })
    ).toThrow(/DISPATCH_OPENCODE_BIN/);
  });
  it("launches restricted engines without permission bypass", () => {
    const bins = { claudeBin: "/x/claude", codexBin: "/x/codex" };
    const claude = engineSpecFor("claude", bins, false);
    expect(claude.args).not.toContain("--dangerously-skip-permissions");
    expect(claude.fullAccess.kind).toBe("approval");
    expect(engineSpecFor("codex", bins, false).env.INITIAL_AGENT_MODE).toBe(
      "read-only"
    );
    expect(engineSpecFor("codex", bins, true).env.INITIAL_AGENT_MODE).toBe(
      "agent-full-access"
    );
  });

  it("defaults CLAUDE_CODE_ARTIFACT on for claude only, as a default rather than a forced env", () => {
    const bins = {
      claudeBin: "/x/claude",
      codexBin: "/x/codex",
      opencodeBin: "/x/opencode",
    };
    expect(engineSpecFor("claude", bins).envDefaults).toEqual({
      CLAUDE_CODE_ARTIFACT: "1",
    });
    // Not part of `env`: a session's explicit value must win over it.
    expect(
      engineSpecFor("claude", bins).env.CLAUDE_CODE_ARTIFACT
    ).toBeUndefined();
    expect(engineSpecFor("codex", bins).envDefaults).toBeUndefined();
    expect(engineSpecFor("opencode", bins).envDefaults).toBeUndefined();
  });
  it("always hands the adapter the launched engine's CLI as an absolute path", () => {
    const bins = {
      claudeBin: "/home/u/.local/bin/claude",
      codexBin: "/opt/homebrew/bin/codex",
    };
    expect(engineSpecFor("codex", bins).env.CODEX_PATH).toBe(
      "/opt/homebrew/bin/codex"
    );
    expect(engineSpecFor("claude", bins).env.CLAUDE_CODE_EXECUTABLE).toBe(
      "/home/u/.local/bin/claude"
    );
  });

  it("refuses a launch whose CLI it could not find, rather than letting the adapter pick its own", () => {
    // Unset, codex-acp falls back to the @openai/codex it depends on.
    expect(() =>
      engineSpecFor("codex", { claudeBin: "/x/claude", codexBin: null })
    ).toThrow(/Could not find the codex CLI/);
    // A bare name is a lookup nobody did; the adapter would do its own.
    expect(() =>
      engineSpecFor("codex", { claudeBin: "/x/claude", codexBin: "codex" })
    ).toThrow(/DISPATCH_CODEX_BIN/);
    expect(() =>
      engineSpecFor("claude", { claudeBin: "", codexBin: "/x/codex" })
    ).toThrow(/Could not find the claude CLI/);
  });

  it("needs no CLI for a fake adapter, which drives none", () => {
    expect(() =>
      engineSpecFor("codex", {
        claudeBin: "claude",
        codexBin: null,
        adapter: { bin: "/fake" },
      })
    ).not.toThrow();
  });
});
