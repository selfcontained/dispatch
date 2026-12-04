/*
 * The embedding is the only source of product behaviour in the runner: the
 * distribution's values by default, and whatever an embedder passes in.
 */
import { afterEach, describe, expect, it } from "vitest";
import { EMBEDDING } from "@dispatch/runner-protocol/distribution";
import { NEUTRAL_EMBEDDING } from "@dispatch/runner-protocol/embedding";
import { runnerEmbedding, type RunnerEmbedding } from "../src/embedding.js";
import { useRunnerEmbedding } from "../src/use-embedding.js";
import {
  childProcessEnv,
  configureChildEnvironment,
} from "../src/workload/shared/process/child-environment.js";
import { loginShellCommand } from "../src/host/host-command.js";
import { buildHostEnv } from "../src/host/host-env.js";
import { defaultPluginSource } from "../src/workload/shared/plugin-status.js";

const other: RunnerEmbedding = {
  profileFiles: ["$HOME/.other/profile"],
  scrubEnv: { prefixes: ["OTHER_"], keys: ["OTHER_SECRET_KEY", "LONE"] },
  engineEnvExcludes: ["OTHER_ADAPTER"],
  excludedDirectories: [".other"],
  engineBinSetting: (engine) => `OTHER_${engine}`,
  plugins: [],
};

afterEach(() => useRunnerEmbedding(NEUTRAL_EMBEDDING));
afterEach(() => configureChildEnvironment(EMBEDDING.scrubEnv));

describe("before an entry passes an embedding", () => {
  it("still keeps the distribution's secrets from every child (fail closed)", () => {
    const env = childProcessEnv({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      DATABASE_URL: "postgres://secret",
      TEST_DATABASE_URL: "postgres://secret",
      PGPASSWORD: "secret",
      TLS_KEY: "secret",
      DISPATCH_AUTH_TOKEN: "secret",
      ANTHROPIC_API_KEY: "secret",
      ANTHROPIC_AUTH_TOKEN: "secret",
      OPENAI_API_KEY: "secret",
      CODEX_API_KEY: "secret",
      GEMINI_API_KEY: "secret",
      GOOGLE_API_KEY: "secret",
      OPENROUTER_API_KEY: "secret",
      AZURE_OPENAI_API_KEY: "secret",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/agent" });
  });

  it("is neutral: no product profile, excludes or plugins", () => {
    expect(runnerEmbedding()).toBe(NEUTRAL_EMBEDDING);
    expect(() => defaultPluginSource()).toThrow(
      "This runner's embedding manages no plugin; pass a plugin source."
    );
    const shell = loginShellCommand(["true"], "/bin/sh").args.join(" ");
    expect(shell).not.toMatch(/\.dispatch/);
  });
});

describe("another embedding", () => {
  it("replaces every product value the runner applies", () => {
    useRunnerEmbedding(other);
    expect(
      childProcessEnv({
        PATH: "/usr/bin",
        OTHER_TOKEN: "secret",
        LONE: "secret",
        DISPATCH_SETTING: "kept: not this embedding's",
      })
    ).toEqual({
      PATH: "/usr/bin",
      DISPATCH_SETTING: "kept: not this embedding's",
    });

    const shell = loginShellCommand(["true"], "/bin/sh").args.join(" ");
    expect(shell).toContain('. "$HOME/.other/profile"');
    expect(shell).not.toMatch(/\.dispatch/);

    const env = buildHostEnv(
      { env: {}, engine: "codex", pathPrefix: [] },
      "/tmp/unused",
      {
        withEngineBinDir: (p) => p ?? "",
        withToolSearchPath: (e) => e,
        isPackageBinDir: () => false,
      },
      {
        PATH: "/usr/bin",
        OTHER_ADAPTER: "x",
        DISPATCH_ACP_ADAPTER_COMMAND: "y",
      }
    );
    expect(env.OTHER_ADAPTER).toBeUndefined();
    expect(env.DISPATCH_ACP_ADAPTER_COMMAND).toBe("y");
  });
});
