import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Milestone 1B gate: the preview browser listener + stream-only client on
// Node, Bun and a compiled Bun binary. pnpm run test:preview-transport:native
it("proxies keep-alive HTTP, WebSocket and SSE through the stream client on Node, Bun and compiled Bun", () => {
  // Build outputs live in the OS temp dir, never the repo.
  const dir = mkdtempSync(join(tmpdir(), "dispatch-preview-transport-"));
  const fixture = fileURLToPath(
    new URL("./fixtures/preview-transport-proof.ts", import.meta.url)
  );
  const upstream = fileURLToPath(
    new URL("./fixtures/upstream-dev-server.mjs", import.meta.url)
  );
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, {
      cwd: dir,
      encoding: "utf8",
      timeout: 180_000,
      env: { ...process.env, PREVIEW_PROOF_UPSTREAM: upstream },
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(result.error, result.stderr).toBeUndefined();
    expect(
      result.status,
      `${command}: ${result.stdout}\n${result.stderr}`
    ).toBe(0);
    return result.stdout;
  };
  try {
    run("bun", [
      "build",
      fixture,
      "--target=node",
      "--outfile",
      join(dir, "proof.mjs"),
    ]);
    run("bun", [
      "build",
      fixture,
      "--compile",
      "--no-compile-autoload-dotenv",
      "--outfile",
      join(dir, "proof"),
    ]);
    for (const [runtime, command, args] of [
      ["Node", "node", [join(dir, "proof.mjs")]],
      ["Bun", "bun", [fixture]],
      ["compiled Bun", join(dir, "proof"), []],
    ] as const) {
      const result = JSON.parse(run(command, [...args]).trim());
      expect(result.ok, runtime).toBe(true);
      expect(result.compiled, runtime).toBe(runtime === "compiled Bun");
      expect(result.keepAlive.upstreamStreams, runtime).toBe(1);
      expect(result.keepAlive.reuses, runtime).toBe(3);
      expect(result.webSocket.status, runtime).toBe(101);
      expect(result.webSocket.subprotocol, runtime).toBe("vite-hmr");
      expect(result.webSocket.hmrRoundTrips, runtime).toBe(3);
      expect(result.sse.upstreamDrainWaits, runtime).toBeGreaterThan(0);
      expect(result.sse.upstreamWrittenWhileStalled, runtime).toBeLessThan(
        result.sse.totalBytes
      );
      expect(result.refusedTunnel.decoyConnections, runtime).toBe(0);
      expect(
        Object.values(result.refusedTunnel.statuses).every((s) => s === 502),
        runtime
      ).toBe(true);
      expect(result.tombstone.status, runtime).toBe(410);
      expect(result.decoyConnections, runtime).toBe(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 600_000);
