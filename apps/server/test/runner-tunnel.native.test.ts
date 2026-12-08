import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// One portable command (all three runtimes, no DB/dev stack):
// pnpm --filter @dispatch/server exec vitest run --config test/fixtures/runner-tunnel.vitest.ts
it("runs the ws carrier proof and records any Bun TLS gate with TLS-only native fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-tunnel-proof-"));
  const fixture = fileURLToPath(
    new URL("./fixtures/runner-tunnel-proof.ts", import.meta.url)
  );
  const run = (cmd: string, args: string[]) => {
    const result = spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: 120_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    process.stderr.write(result.stderr ?? "");
    const detail = `${cmd}: signal=${result.signal}\n${result.stdout}${result.stderr}`;
    expect(result.error, detail).toBeUndefined();
    expect(result.status, detail).toBe(0);
    return result.stdout;
  };
  const results: Record<string, unknown> = {};
  const modes: Record<string, string> = {};
  const probe = (runtime: string, command: string, args: string[]) => {
    const output = run(command, args);
    const result = JSON.parse(output.trim());
    results[runtime] = result;
    modes[runtime] = result.outcome;
    if (result.gateFailure) {
      process.stderr.write(
        `GATE FAILED (${runtime}): ws TLS failed; native fallback proves TLS only. Other carrier items UNTESTED.\n`
      );
      expect(runtime).not.toBe("Node");
      expect(result.outcome).toBe("ws-failed-fallback-tls-only");
      expect(result.gateFailure.item).toBe("custom-ca");
      expect(result.gateFailure.code).toBe("BUN_TLS_HANDSHAKE_FAILED");
      expect(result.gateFailure.error).toMatch(/TLS handshake failed/);
      expect(result.fallback.pass).toBe(true);
    } else {
      expect(result.items).toHaveLength(6);
      expect(result.eachDirectionBytes).toBe(100 * 1024 * 1024);
      expect(result.callsDuringBulk).toBeGreaterThanOrEqual(32);
    }
    process.stdout.write(`${runtime}: ${output}`);
  };
  try {
    const openssl = (...args: string[]) =>
      execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
    writeFileSync(
      join(dir, "ca.cnf"),
      "[req]\ndistinguished_name=dn\n[dn]\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n"
    );
    for (const name of ["ca", "wrong-ca"])
      openssl(
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        `${name}-key.pem`,
        "-out",
        `${name}.pem`,
        "-days",
        "1",
        "-subj",
        `/CN=${name}`,
        "-config",
        "ca.cnf",
        "-extensions",
        "v3_ca"
      );
    openssl(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "server-key.pem",
      "-out",
      "server.csr",
      "-subj",
      "/CN=127.0.0.1"
    );
    writeFileSync(
      join(dir, "extensions"),
      "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca-key.pem",
      "-CAcreateserial",
      "-out",
      "server.pem",
      "-days",
      "1",
      "-extfile",
      "extensions"
    );
    run("bun", [
      "build",
      fixture,
      "--target=node",
      "--outfile",
      join(dir, "probe.mjs"),
    ]);
    probe("Node", "node", [join(dir, "probe.mjs"), dir]);
    probe("Bun", "bun", [fixture, dir]);
    run("bun", [
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      fixture,
      "--outfile",
      join(dir, "probe"),
    ]);
    probe("compiled Bun", join(dir, "probe"), [dir]);
    expect(
      modes["compiled Bun"],
      `Bun source=${modes.Bun}; compiled=${modes["compiled Bun"]}`
    ).toBe(modes.Bun);
  } catch (error) {
    results.harnessError = String(error);
    throw error;
  } finally {
    if (process.env.DISPATCH_TUNNEL_REPORT)
      writeFileSync(
        process.env.DISPATCH_TUNNEL_REPORT,
        JSON.stringify(results, null, 2)
      );
    rmSync(dir, { recursive: true, force: true });
  }
}, 420_000);
