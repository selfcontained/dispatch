/** Native engine/provider conversion; MCP authorization policy stays in-process. */
import { startPublicRunner } from "./helpers/public-runner.js";
import { createRunnerUsage } from "../src/agents/codex-reset.js";
import { localLaunchSettings } from "../src/agents/acp/launch-env.js";
import { runnerPluginChecker } from "../src/routes/plugin.js";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import Fastify from "fastify";
const key = "a8b3cda6-7890-4a17-a031-9affc78a1eba";
const outcome = {
  code: "ok",
  windowsReset: 1,
  credit: { id: "mock-credit", title: "Mock reset", expiresAt: null },
};
it("converts private provider usage/reset replies and applies a fixture CLI plugin through the public runner", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "native-engine-boundary-"));
  const mockProvider = Fastify();
  let runner: Awaited<ReturnType<typeof startPublicRunner>> | undefined;
  try {
    const codexBin = path.join(home, "codex");
    await mkdir(path.join(home, ".codex"));
    await writeFile(
      path.join(home, ".codex", "auth.json"),
      JSON.stringify({
        tokens: {
          account_id: "native-fixture-account",
          access_token: "native-fixture-token",
        },
      })
    );
    await writeFile(
      codexBin,
      `#!/bin/sh
cd "$(dirname "$0")"
case "$*" in
  "plugin list --json")
    if test -f installed; then
      echo '{"installed":[{"pluginId":"dispatch@dispatch","version":"1.2.3","enabled":true}]}'
    else
      echo '{"installed":[]}'
    fi ;;
  "plugin marketplace list --json")
    printf '{"marketplaces":[{"name":"dispatch","root":"%s"}]}\n' "$PWD" ;;
  "plugin marketplace upgrade dispatch --json") ;;
  "plugin add dispatch@dispatch") touch installed ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 }
    );
    const consume = vi.fn();
    mockProvider.all("/*", async (request) => {
      expect(request.headers.authorization).toBe("Bearer native-fixture-token");
      expect(request.headers["chatgpt-account-id"]).toBe(
        "native-fixture-account"
      );
      const pathname = new URL(request.url, "http://fixture").pathname;
      if (pathname.endsWith("/consume")) {
        consume(
          (request.body as { redeem_request_id: string }).redeem_request_id
        );
        return {
          code: outcome.code,
          windows_reset: outcome.windowsReset,
          credit: { id: outcome.credit.id, title: outcome.credit.title },
        };
      }
      if (pathname.endsWith("/usage"))
        return {
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 25,
              limit_window_seconds: 604800,
            },
          },
        };
      return { available_count: 3, applicable_available_count: 0 };
    });
    const providerOrigin = await mockProvider.listen({
      host: "127.0.0.1",
      port: 0,
    });
    runner = await startPublicRunner({
      env: {
        HOME: home,
        CODEX_HOME: path.join(home, ".codex"),
        PATH: "/usr/bin:/bin",
      },
      providerOrigin,
      launchEnvironment: JSON.stringify(
        localLaunchSettings({
          filesRoot: home,
          dispatchBinDir: home,
          claudeBin: "/fixture/missing-claude",
          codexBin,
          tls: undefined,
        } as never)
      ),
    });

    const { providerPlans, redeemCodexReset } = createRunnerUsage(
      runner.engines
    );
    expect(await providerPlans()).toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({
          engine: "codex",
          plan: "Plus",
          source: "live",
        }),
      ]),
    });
    const plugins = runnerPluginChecker(runner.engines);
    expect(await plugins.getStatus("codex")).toMatchObject({
      installed: false,
    });
    expect(await plugins.install("codex")).toMatchObject({
      status: { installed: true, currentVersion: "1.2.3" },
      error: null,
    });
    const [first, replay] = await Promise.all([
      redeemCodexReset(key),
      redeemCodexReset(key),
    ]);
    expect(first).toMatchObject({ outcome, error: null, refreshError: null });
    expect(replay).toEqual(first);
    expect(consume).toHaveBeenCalledExactlyOnceWith(key);
  } finally {
    await runner?.stop();
    await mockProvider.close();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
