import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";

// One portable command (all three runtimes, no DB/dev stack):
// pnpm --filter @dispatch/runner-client exec vitest run --config test/fixtures/runner-tunnel.vitest.ts
it("proves all carrier items for native Bun clients on Fastify and Bun servers", async () => {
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
  const children: { child: ReturnType<typeof spawn>; closed: Promise<void> }[] =
    [];
  const stopChildren = async () => {
    for (const { child } of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    await Promise.all(children.map(({ closed }) => closed));
  };
  onTestFinished(async () => {
    await stopChildren();
    rmSync(dir, { recursive: true, force: true });
  });
  const results: Record<string, unknown> = {};
  const modes: Record<string, string> = {};
  const probe = async (runtime: string, command: string, args: string[]) => {
    // The controller owns process cleanup, as with other native fixtures. A
    // complete JSON result is the explicit signal to stop this isolated server.
    // Post-result shutdown/crashes are deliberately outside proof scope.
    const offset = command.endsWith("/probe") ? 1 : 2;
    const expectedServer = args[offset] ?? "fastify",
      expectedClient = args[offset + 1] ?? "ws";
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
      children.push({
        child,
        closed: new Promise<void>((resolve) =>
          child.once("close", () => resolve())
        ),
      });
      let stdout = "",
        stderr = "",
        complete = false;
      const watchdog = setTimeout(() => {
        child.kill("SIGKILL");
      }, 120_000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (!complete && stdout.includes("\n")) {
          try {
            JSON.parse(stdout.trim());
            complete = true;
            child.kill("SIGKILL");
          } catch {
            /* incomplete result */
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.once("error", reject);
      child.once("close", (code, signal) => {
        clearTimeout(watchdog);
        process.stderr.write(stderr);
        if (complete && (signal === "SIGKILL" || code === 0)) resolve(stdout);
        else
          reject(
            new Error(
              `${runtime}: code=${code}, signal=${signal}\n${stdout}${stderr}`
            )
          );
      });
    });
    const result = JSON.parse(output.trim());
    results[runtime] = result;
    expect(result.serverKind).toBe(expectedServer);
    expect(result.clientKind).toBe(expectedClient);
    modes[runtime] = result.outcome;
    if (result.gateFailure) {
      expect(runtime).toMatch(/ws gate/);
      expect(result.outcome).toBe("ws-ca-gate-failed");
      expect(result.gateFailure.code).toBe("BUN_TLS_HANDSHAKE_FAILED");
      expect(result.gateFailure.message).toMatch(/TLS handshake failed/);
    } else {
      expect(result.outcome).toBe("full-carrier-proof");
      expect(result.overflowGuardCases).toHaveLength(2);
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
    openssl(
      "req",
      "-new",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "runner-key.pem",
      "-out",
      "runner.csr",
      "-subj",
      "/CN=runner-test"
    );
    openssl(
      "x509",
      "-req",
      "-in",
      "runner.csr",
      "-CA",
      "ca.pem",
      "-CAkey",
      "ca-key.pem",
      "-CAcreateserial",
      "-out",
      "runner.pem",
      "-days",
      "1"
    );
    run("bun", [
      "build",
      fixture,
      "--target=node",
      "--outfile",
      join(dir, "probe.mjs"),
    ]);
    await probe("Node", "node", [join(dir, "probe.mjs"), dir]);
    await probe("Bun ws gate", "bun", [fixture, dir]);
    await probe("Bun native/Fastify", "bun", [
      fixture,
      dir,
      "fastify",
      "native",
    ]);
    await probe("Bun native/Bun.serve", "bun", [fixture, dir, "bun", "native"]);
    run("bun", [
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      fixture,
      "--outfile",
      join(dir, "probe"),
    ]);
    await probe("compiled Bun ws gate", join(dir, "probe"), [dir]);
    await probe("compiled Bun native/Fastify", join(dir, "probe"), [
      dir,
      "fastify",
      "native",
    ]);
    await probe("compiled Bun native/Bun.serve", join(dir, "probe"), [
      dir,
      "bun",
      "native",
    ]);
    for (const mode of ["ws gate", "native/Fastify", "native/Bun.serve"]) {
      expect(modes[`compiled Bun ${mode}`], mode).toBe(modes[`Bun ${mode}`]);
    }
  } catch (error) {
    results.harnessError = String(error);
    throw error;
  } finally {
    await stopChildren();
    try {
      if (process.env.DISPATCH_TUNNEL_REPORT)
        writeFileSync(
          process.env.DISPATCH_TUNNEL_REPORT,
          JSON.stringify(results, null, 2)
        );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 420_000);
