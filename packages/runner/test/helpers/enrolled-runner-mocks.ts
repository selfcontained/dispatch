import { vi } from "vitest";

const { reportIdentity, dial, spawnWorker, bound, passwdShell } = vi.hoisted(
  () => {
    const passwdShell = { value: "/bin/sh" };
    const reportIdentity = vi.fn();
    Object.defineProperty(
      reportIdentity,
      Symbol.for("nodejs.util.promisify.custom"),
      {
        value: (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            if (args[0] === "/usr/bin/getent") {
              resolve({
                stdout: `fixture:x:1000:1001::/fixture:${passwdShell.value}\n`,
              });
              return;
            }
            reportIdentity(
              ...args,
              (error: Error | null, stdout: string, stderr: string) => {
                if (error) reject(error);
                else resolve({ stdout, stderr });
              }
            );
          }),
      }
    );
    return {
      reportIdentity,
      dial: vi.fn(),
      spawnWorker: vi.fn(),
      bound: { cwd: "/srv/runner/sessions/fixture/checkout", calls: 0 },
      passwdShell,
    };
  }
);

vi.mock("node:process", async (original) => {
  const { default: process } = await original<{
    default: typeof import("node:process");
  }>();
  return {
    default: Object.create(process, {
      platform: { value: "linux" },
      getuid: { value: () => 0 },
    }),
  };
});
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  chown: vi.fn(async () => {}),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: reportIdentity,
  spawn: spawnWorker,
}));
vi.mock("../../src/workload/agents/remote/tunnel.js", () => ({
  createRunnerTunnel: (input: {
    endpoint: URL;
    ca: Buffer;
    cert: Buffer;
    key: Buffer;
  }) => {
    const socket = dial({
      ...input,
      host: input.endpoint.hostname,
      port: Number(input.endpoint.port || 443),
      rejectUnauthorized: true,
    });
    return {
      carrier: socket,
      ready: new Promise((resolve) =>
        socket.once("secureConnect", () => resolve(socket))
      ),
    };
  },
}));
vi.mock(
  "../../src/workload/agents/remote/session-processes.js",
  async (original) => ({
    ...(await original<
      typeof import("../../src/workload/agents/remote/session-processes.js")
    >()),
    createSessionProcesses: () => ({ acquire: () => () => {} }),
  })
);
// The supervisor's own binding resolution, standing in for its files.
vi.mock(
  "../../src/workload/agents/remote/session-supervisor.js",
  async (original) => {
    const real =
      await original<
        typeof import("../../src/workload/agents/remote/session-supervisor.js")
      >();
    return {
      ...real,
      createSessionSupervisor: async (
        config: Parameters<typeof real.createSessionSupervisor>[0]
      ) => {
        const supervisor = await real.createSessionSupervisor(config);
        return Object.assign(supervisor, {
          async withCommandCheckout<T>(
            _agentId: string,
            _checkout: string,
            _signal: AbortSignal,
            run: (cwd: string) => Promise<T>
          ) {
            if (_agentId !== "fixture") return null;
            bound.calls += 1;
            return run(bound.cwd);
          },
        });
      },
    };
  }
);

import { rootCertificates } from "node:tls";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
const unprivilegedStatus = [
  "Uid:\t1000\t1000\t1000\t1000",
  "Gid:\t1001\t1001\t1001\t1001",
  "Groups:\t1001 2000",
  "CapInh:\t0000000000000000",
  "CapPrm:\t0000000000000000",
  "CapEff:\t0000000000000000",
  "CapBnd:\t0000000000000000",
  "CapAmb:\t0000000000000000",
  "NoNewPrivs:\t1",
].join("\n");

export async function configureEnrolledRunner(root: string, response: unknown) {
  let config: string;
  config = path.join(root, "runner.json");
  const key = path.join(root, "key");
  await writeFile(key, rootCertificates[0]!, { mode: 0o600 });
  await writeFile(
    config,
    JSON.stringify({
      endpoint: "https://192.0.2.1",
      key,
      cert: key,
      ca: key,
      state: path.join(root, "state"),
      uid: 1000,
      gid: 1001,
      home: root,
      path: "/usr/bin:/bin",
      bins: {},
    })
  );
  reportIdentity.mockImplementation((_command, _args, _options, callback) =>
    callback(null, unprivilegedStatus, "")
  );
  spawnWorker.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    let input = "";
    child.stdin.on("data", (chunk) => (input += chunk));
    child.stdin.on("end", () => {
      (spawnWorker as unknown as { input?: string }).input = input;
      child.stdout.end(JSON.stringify({ data: response }));
      child.stderr.end();
      setImmediate(() => child.emit("exit", 0, null));
    });
    return child;
  });
  return config;
}

export { reportIdentity, dial, spawnWorker, bound, passwdShell };
