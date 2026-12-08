import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// Portable real-service proof, all three runtimes:
// pnpm --filter @dispatch/runner-conformance exec vitest run --config test/service-native.vitest.ts
it("serves pinned runner HTTPS and credited operations in Node, Bun and compiled Bun", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-service-proof-"));
  const fixture = fileURLToPath(
    new URL("./fixtures/runner-service-proof.ts", import.meta.url)
  );
  const run = (command: string, args: string[]) => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: 120_000,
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
      const output = run(command, [...args]);
      const result = JSON.parse(output.trim());
      expect(result.signedEnrolledHandshake).toBe(true);
      expect(result.creditedBytes).toBe(100 * 1024 * 1024);
      expect(result.revokeClosed).toBe(true);
      expect(result.largeReplyBytes).toEqual([
        4 * 1024 * 1024,
        20 * 1024 * 1024,
      ]);
      expect(result.unsupportedContractRecorded).toBe(true);
      expect(result.curlPinnedInstall).toBe(true);
      expect(result.legacyPeerLogged).toBe(true);
      process.stdout.write(`${runtime}: ${JSON.stringify(result)}\n`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 420_000);
