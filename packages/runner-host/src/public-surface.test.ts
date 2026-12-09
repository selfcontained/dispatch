import { sessionFromWire } from "@dispatch/runner-protocol/contract";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import * as host from "./index.js";
import * as testing from "./testing.js";
import * as runnerTesting from "@dispatch/runner/testing";

it("exports a factory and contract errors, with no implementation entry paths", () => {
  expect(Object.keys(testing).sort()).toEqual([
    "createInProcessCheckout",
    "createInProcessUpcallLane",
  ]);
  expect(Object.keys(runnerTesting).sort()).toEqual([
    "createInProcessCheckout",
    "createInProcessUpcallLane",
  ]);
  expect(testing.createInProcessCheckout).toBe(
    runnerTesting.createInProcessCheckout
  );
  // Server tests share the real in-memory carrier through the test-only facade.
  expect(testing.createInProcessUpcallLane).toBe(
    runnerTesting.createInProcessUpcallLane
  );
  const hostRequire = createRequire(import.meta.url);
  expect(hostRequire.resolve("@dispatch/runner/testing")).toContain(
    "runner/src/testing.ts"
  );
  expect(() =>
    hostRequire.resolve("@dispatch/runner/testing/internal")
  ).toThrow();
  expect(Object.keys(host).sort()).toEqual(
    [
      "RunnerAcknowledgementLost",
      "RunnerCapabilityUnavailable",
      "RunnerHostGone",
      "RunnerRequestError",
      "RunnerResumeRefused",
      "RunnerRevoked",
      "RunnerUnavailable",
      "RunnerUpdateFenced",
      "RunnerUpdateIneligible",
      "createRunnerDirectory",
    ].sort()
  );
  // A Dispatch worktree can be nested below another checkout's node_modules.
  // Exercise this installation's links without inheriting that unrelated graph.
  const isolated = mkdtempSync(path.join(tmpdir(), "runner-host-resolution-"));
  for (const app of ["server", "web"]) {
    mkdirSync(path.join(isolated, app));
    symlinkSync(
      new URL(`../../../apps/${app}/node_modules`, import.meta.url),
      path.join(isolated, app, "node_modules"),
      "dir"
    );
  }
  const server = createRequire(path.join(isolated, "server/package.json"));
  const web = createRequire(path.join(isolated, "web/package.json"));
  try {
    expect(server.resolve("@dispatch/runner-host")).toContain("runner-host");
    expect(server.resolve("@dispatch/runner-host/testing")).toContain(
      "testing.ts"
    );
    for (const specifier of [
      "@dispatch/runner",
      "@dispatch/runner/composition",
      "@dispatch/runner/testing",
      "@dispatch/runner-client",
      "@dispatch/runner-client/session",
      "@dispatch/runner-host/runners/local",
      "@dispatch/runner-host/src/runners/local.ts",
      "@dispatch/runner-host/testing/internal",
      "@dispatch/runner-host/src/testing.ts",
    ]) {
      expect(() => server.resolve(specifier), specifier).toThrow();
    }
    for (const specifier of [
      "@dispatch/runner-host",
      "@dispatch/runner-host/testing",
      "@dispatch/runner-client",
      "@dispatch/runner-protocol",
    ]) {
      expect(() => web.resolve(specifier), specifier).toThrow();
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

// These assertions compile against the root factory's nested public result.
function lifecycleContract(host: ReturnType<typeof hostFactory>) {
  const runner = host.lifecycle?.connection();
  if (!runner) return;
  // @ts-expect-error Endpoint mutation is owned by the private carrier.
  runner.setEndpoint(null);
  // @ts-expect-error Carrier shutdown is owned by lifecycle.stop().
  runner.close();
  // @ts-expect-error The concrete carrier's endpoint is private.
  runner.endpoint;
  // @ts-expect-error Native transfer methods stay inside directory composition.
  runner.getFile;
}
import { createRunnerDirectory as hostFactory } from "./index.js";
void lifecycleContract;

it("returns a lifecycle protocol facade without carrier ownership methods", async () => {
  const local = await import("./runners/local.js");
  const { runnerIdentities } = await import("./runners/identity.js");
  const carrier = {
    describe: vi.fn(),
    connection: { state: "ready", epoch: 1, onChange: vi.fn() },
    call: vi.fn().mockResolvedValue({ sessions: 0 }),
    open: vi.fn(),
    openStream: vi.fn(),
    getFile: vi.fn().mockResolvedValue(Buffer.from("native file bytes")),
    setEndpoint: vi.fn(),
    close: vi.fn(),
  };
  const stop = vi.fn().mockResolvedValue(undefined);
  const identity = vi.spyOn(runnerIdentities, "builtIn").mockReturnValue({
    id: "opaque",
    name: "Runner",
    builtIn: true,
    revoked: false,
  });
  const spawn = vi.spyOn(local, "startLocalRunnerProcess").mockReturnValue({
    runner: carrier,
    stop,
  } as unknown as import("./runners/local.js").LocalRunnerProcess);
  try {
    const composed = hostFactory({
      privateState: {
        readPrivate: async () => "",
        writeAtomic: async () => {},
        syncDirectory: async () => {},
      },
      engines: {
        runnerPluginChecker: () => {
          throw new Error("Unused engine port");
        },
        engineStatusPresentation: async () => [],
      },
      lifecycle: {
        readLocalBindings: async () => [],
        stateRoot: "/tmp/unused-runner-host-test",
        filesRoot: "/tmp/unused-runner-host-test",
        build: { version: "test", revision: null },
        log: { info() {}, warn() {} },
        databaseReady: async () => {},
      },
    });
    const lifecycle = composed.lifecycle!;
    lifecycle.start({ frozen: false, onReady() {} });
    const runner = lifecycle.connection()!;
    expect(runner).not.toBe(carrier);
    expect(Object.keys(runner).sort()).toEqual([
      "call",
      "connection",
      "describe",
      "open",
      "openStream",
    ]);
    await expect(runner.call("runner.health", {})).resolves.toEqual({
      sessions: 0,
    });
    expect(carrier.call).toHaveBeenCalledWith("runner.health", {});
    expect(carrier.call.mock.contexts[0]).toBe(carrier);
    const placement = composed.placementForRunner("opaque");
    const directory = composed.runnerDirectory(
      { child: () => runner },
      {
        id: "agt_boundary",
        cwd: "/tmp/unused-runner-host-test",
        worktreePath: null,
        workspacePath: null,
        placement,
      }
    );
    const downloaded = await directory.for(placement).call("files.get", {
      session: sessionFromWire("agt_boundary"),
      path: "artifact.txt",
    });
    expect(composed.takeSessionFileBytes(downloaded.blob)?.toString()).toBe(
      "native file bytes"
    );
    expect(carrier.getFile).toHaveBeenCalledOnce();
    expect(runner).not.toHaveProperty("getFile");
    expect(runner).not.toHaveProperty("setEndpoint");
    expect(runner).not.toHaveProperty("close");
    await lifecycle.stop();
    expect(stop).toHaveBeenCalledOnce();
    expect(lifecycle.connection()).toBeUndefined();
    expect(carrier.setEndpoint).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    identity.mockRestore();
  }
});
