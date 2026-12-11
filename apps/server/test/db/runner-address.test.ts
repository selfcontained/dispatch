import { runnerSessionReferences } from "../../src/runners/session-references.js";
import { testRunnerListener } from "../helpers/runner-host-public.js";
import "../setup-runner-identity.js";
import { execFile } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRunnerDirectory } from "@dispatch/runner-host";
import type { RunnerListenerFactory } from "@dispatch/runner-host";
import type { Pool } from "pg";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runTestMigrations, setupTestDb, teardownTestDb } from "./setup.js";

// The listener binds loopback; curl's --connect-to sends each chosen address
// there while still verifying the certificate against that address, which is
// the check the installer's downloads make.
const run = promisify(execFile);
let pool: Pool;
let root: string;
let service: Parameters<RunnerListenerFactory>[1];
let management: ReturnType<typeof controller>;

function controller() {
  const factory: RunnerListenerFactory = (context, runners, tunnel) => {
    service = runners;
    return testRunnerListener(context, runners, tunnel);
  };
  return createRunnerDirectory({
    management: {
      enrollment: {
        pool,
        sessionReferences: runnerSessionReferences(pool),
        authorityKeyDirectory: root,
        listenerFactory: factory,
      },
      directory: {},
    },
  }).management!.management!;
}

beforeEach(async () => {
  vi.stubEnv("DISPATCH_RUNNER_HOST", "127.0.0.1");
  vi.stubEnv("DISPATCH_RUNNERS", "1");
  vi.stubEnv("DISPATCH_RUNNER_PORT", "");
  vi.stubEnv("DISPATCH_RUNNER_ENDPOINT_HOST", undefined);
  pool = await setupTestDb();
  await runTestMigrations();
  root = mkdtempSync(path.join(tmpdir(), "runner-address-"));
  management = controller();
});

afterEach(async () => {
  await management.close();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await teardownTestDb();
});

async function curl(origin: string, route: string, args: string[]) {
  const { hostname, port } = new URL(origin);
  const result = await run("curl", [
    "-sS",
    "--noproxy",
    "*",
    "--connect-to",
    `${hostname}:${port}:127.0.0.1:${port}`,
    ...args,
    origin + route,
  ]).catch((error: { code: number }) => ({ stdout: "", code: error.code }));
  return { body: result.stdout, exit: "code" in result ? result.code : 0 };
}

/** As the install command does: pinned key first, then the CA by name. */
async function trust(endpoint: { origin: string; pin: string }) {
  const fetched = await curl(endpoint.origin, "/runner/v1/ca", [
    "-k",
    "--pinnedpubkey",
    `sha256//${endpoint.pin}`,
  ]);
  const file = path.join(root, "ca.pem");
  writeFileSync(file, (JSON.parse(fetched.body) as { ca: string }).ca);
  return file;
}

const verify = (origin: string, ca: string) =>
  curl(origin, "/ping", ["--cacert", ca]);

it.each(["100.64.0.9", "mac.example.test"])(
  "serves a certificate the installer verifies for the chosen %s",
  async (address) => {
    const first = await management.artifactEndpoint("192.0.2.10");
    const ca = await trust(first);
    const origin = (host: string) => first.origin.replace("192.0.2.10", host);

    expect((await verify(origin(address), ca)).exit).toBe(60);

    const chosen = await management.artifactEndpoint("192.0.2.10", address);
    expect(chosen.origin).toBe(origin(address));
    expect((await verify(chosen.origin, ca)).exit).toBe(0);
    // Same key and CA: a command copied earlier still works.
    expect(chosen.pin).toBe(first.pin);
    expect(await trust(first)).toBe(ca);
    expect((await verify(first.origin, ca)).exit).toBe(0);
    // An address nobody asked for still fails cleanly.
    expect((await verify(origin("203.0.113.5"), ca)).exit).toBe(60);
  }
);

it("rejects an address that is not a host", async () => {
  for (const address of ["", "mac:50609", "https://mac", "a b"])
    await expect(
      management.artifactEndpoint(undefined, address)
    ).rejects.toMatchObject({ status: 400 });
});

const entry = (address: string) => ({
  address,
  family: "IPv4" as const,
  internal: false,
  netmask: "255.255.255.0",
  mac: "00:00:00:00:00:00",
  cidr: `${address}/24`,
});

function interfaces(...addresses: string[]) {
  vi.spyOn(os, "networkInterfaces").mockReturnValue({
    net0: addresses.map(entry),
  });
}

it("covers an interface that appears after the certificate was issued", async () => {
  vi.stubEnv("DISPATCH_RUNNER_HOST", "0.0.0.0");
  await management.close();
  management = controller();
  interfaces("192.0.2.10");
  const endpoint = await management.artifactEndpoint("192.0.2.10");
  const ca = await trust(endpoint);
  const origin = (host: string) => endpoint.origin.replace("192.0.2.10", host);
  expect((await verify(origin("198.51.100.7"), ca)).exit).toBe(60);

  interfaces("192.0.2.10", "198.51.100.7");
  const listed = await management.addresses("192.0.2.10");
  expect(listed.preferred).toBe("192.0.2.10");
  expect(listed.addresses.map((entry) => entry.address)).toContain(
    "198.51.100.7"
  );
  expect((await verify(origin("198.51.100.7"), ca)).exit).toBe(0);

  // A connection on a still unlisted local address re-issues too. The next
  // request queues behind that refresh.
  service.reached("::ffff:198.51.100.8");
  await management.addresses("192.0.2.10");
  expect((await verify(origin("198.51.100.8"), ca)).exit).toBe(0);
});

it("leaves a new virtual interface out until it is chosen", async () => {
  vi.stubEnv("DISPATCH_RUNNER_HOST", "0.0.0.0");
  await management.close();
  management = controller();
  // Judged by name away from Linux, which needs no sysfs entry.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    interfaces("192.0.2.10");
    const endpoint = await management.artifactEndpoint("192.0.2.10");
    const ca = await trust(endpoint);
    const bridge = endpoint.origin.replace("192.0.2.10", "198.51.100.7");
    vi.spyOn(os, "networkInterfaces").mockReturnValue({
      net0: [entry("192.0.2.10")],
      bridge100: [entry("198.51.100.7")],
    });
    const listed = await management.addresses("192.0.2.10");
    expect(listed.addresses).toContainEqual({
      address: "198.51.100.7",
      interface: "bridge100",
      virtual: true,
    });
    expect((await verify(bridge, ca)).exit).toBe(60);
    await management.artifactEndpoint("192.0.2.10", "198.51.100.7");
    expect((await verify(bridge, ca)).exit).toBe(0);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it("keeps a connecting runner on the address it dialed", async () => {
  // Typed the long way; a runner's Host header carries the short one.
  const dialed = (
    await management.artifactEndpoint(undefined, "FD00:0:0:0:0:0:0:1")
  ).origin;
  expect(new URL(dialed).hostname).toBe("[fd00::1]");
  const ca = await trust(await management.artifactEndpoint("192.0.2.10"));
  const publicKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .publicKey.export({ type: "spki", format: "pem" })
    .toString();
  const reply = await curl(dialed, "/api/runners/connect", [
    "--cacert",
    ca,
    "-H",
    "content-type: application/json",
    "--data",
    JSON.stringify({ publicKey }),
  ]);
  const created = JSON.parse(reply.body) as { id: string; code: string };
  // The operator approves from a browser on a different address.
  await management.approveConnectRequest(
    created.id,
    created.code,
    "mac",
    "192.0.2.10"
  );
  const polled = await curl(dialed, `/api/runners/connect/${created.id}`, [
    "--cacert",
    ca,
  ]);
  const approved = JSON.parse(polled.body) as {
    endpoint: string;
    cert: string;
    ca: string;
  };
  expect(approved.endpoint).toBe(dialed);
  expect(
    new X509Certificate(approved.cert).verify(
      new X509Certificate(approved.ca).publicKey
    )
  ).toBe(true);
});
