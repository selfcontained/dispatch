import {
  runnerIdFromWire,
  sessionToWire,
  type RunnerDescription,
} from "@dispatch/runner-protocol/contract";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import {
  decodeSessionFrame,
  mapIncomingFrames,
} from "../../../runner-client/src/v1/host.js";
import { startInProcessHost } from "./inprocess-host.js";
import { join } from "node:path";
import { WriteFence } from "../../../runner/src/local/fence.js";
import { BindingStore } from "../../../runner/src/local/bindings.js";
import type { WorkspacePort } from "../../../runner/src/platform/types.js";
import { repositoryWorkspaceDisposer } from "../../../runner/src/local/workspace.js";
import {
  repositoryClone as makeRepositoryClone,
  workspaceHandlers,
} from "../../../runner/src/core/workspace.js";
import {
  checkoutHandlers,
  checkoutOpens,
} from "../../../runner/src/core/checkout.js";
import { createLaunchFolderProbes } from "../../../runner/src/workload/agents/local-workspace-probes.js";
import { LocalRunnerSession } from "../../../runner-client/src/session/local-runner.js";
import { localSessionHandlers } from "../../../runner/src/local/sessions.js";
import {
  localHostEntry,
  writeLocalHostLaunch,
} from "../../../runner/src/host/local-host-entry.js";
import { serveSocket } from "../../../runner/src/local/socket-server.js";
import { githubHandlers } from "../../../runner/src/core/github.js";
import { GitHubRunnerExecutor } from "../../../runner/src/workload/agents/remote/github-runner-executor.js";
import {
  githubWorkload,
  checkoutWorkload,
  workspaceWorkload,
} from "./checkout-workload.js";

const envScopes: Array<{ env: Record<string, string> }> = [];
let baseEnv: NodeJS.ProcessEnv;
const applyEnvironment = () => {
  process.env = Object.assign(
    {},
    baseEnv,
    ...envScopes.map((scope) => scope.env)
  );
};

/** Core handlers and typed client in this process; no supervisor, worker or engine. */
export function startInProcessRunner(
  stateRoot: string,
  _options: {
    env?: Record<string, string>;
    backoffMs?: number;
    entry?: string;
    workspace?: Partial<WorkspacePort>;
    frozen?: boolean;
    workload?: Partial<typeof checkoutWorkload>;
  } = {}
) {
  if (!envScopes.length) baseEnv = process.env;
  const environment = { env: _options.env ?? {} };
  envScopes.push(environment);
  applyEnvironment();
  const fence = new WriteFence(_options.frozen);
  const store = new BindingStore(stateRoot);
  const workspace = {
    ...workspaceWorkload,
    ..._options.workspace,
    launchProbes: createLaunchFolderProbes(() => false),
  };
  const gh = new GitHubRunnerExecutor(
    process.env,
    (bin, args) => ({ bin, args }),
    undefined,
    { resolve: async (tool) => tool, invalidate() {} }
  );
  const github = {
    ...githubWorkload,
    management: gh,
    repositories: async ({
      query,
    }: import("@dispatch/runner-protocol/contract").Req<"github.repositories">) =>
      gh.handle(
        { type: "repositorySearch", query },
        new AbortController().signal
      ) as never,
  };
  const platform = {
    workload: { ...checkoutWorkload, ..._options.workload },
    workspace,
    github,
  };
  const description: RunnerDescription = {
    runnerId: runnerIdFromWire("local"),
    displayName: "Local",
    build: { version: "1.0.0-fixture", revision: "a".repeat(40) },
    protocol: 1,
    engines: [],
    capabilities: { pathCheckoutViews: true },
  };
  const session = new LocalRunnerSession({ description });
  const socketRoot = mkdtempSync("/tmp/inprocess-runner-");
  const nonce = "fixture";
  const hosts = new Map<
    string,
    Awaited<ReturnType<typeof startInProcessHost>>
  >();
  const repositoryClone = makeRepositoryClone(
    workspace.repository,
    join(stateRoot, "repositories")
  );
  const workspaceCalls = workspaceHandlers(stateRoot, store, workspace);
  const sessions = localSessionHandlers({
    root: stateRoot,
    entry: localHostEntry(undefined, () => "http://127.0.0.1:12345"),
    sweepMs: null,
    retireBinding: (key) => store.retire(key),
    discardWorkspace: repositoryWorkspaceDisposer(stateRoot, workspaceCalls),
  });
  const starting = serveSocket(
    join(socketRoot, "r.sock"),
    nonce,
    {
      calls: {
        ...githubHandlers(platform),
        ...checkoutHandlers(store, platform, repositoryClone),
        ...workspaceCalls,
        "runner.describe": () => description,
        "session.retire": sessions.calls["session.retire"],
        "session.discard": sessions.calls["session.discard"],
        "session.alive": sessions.calls["session.alive"],
        "session.launch": async (request) => {
          const dir = join(stateRoot, sessionToWire(request.session));
          mkdirSync(dir, { recursive: true });
          await writeLocalHostLaunch(
            dir,
            request,
            _options.env?.RUNNER_LOCAL_LAUNCH
              ? JSON.parse(_options.env.RUNNER_LOCAL_LAUNCH)
              : undefined,
            "http://127.0.0.1:12345"
          );
          writeFileSync(join(dir, "host.log"), "", { flag: "a" });
          hosts.set(
            sessionToWire(request.session),
            await startInProcessHost(dir)
          );
          return {};
        },
        "session.stop": async ({ session }) => {
          const host = hosts.get(sessionToWire(session));
          if (host && host.exitCode === null) {
            const exited = once(host, "exit");
            host.kill();
            await exited;
          }
          return {};
        },
      },
      opens: {
        ...checkoutOpens(store, platform),
        "session.attach": async ({ session }) => {
          const key = sessionToWire(session);
          const socket = net.createConnection(
            join(stateRoot, key, "host.sock")
          );
          await once(socket, "connect");
          return {
            info: {},
            channel: mapIncomingFrames(socket, (frame) =>
              decodeSessionFrame(frame, key)
            ),
          };
        },
      },
    },
    fence
  ).then((server) => {
    session.setEndpoint({ socket: join(socketRoot, "r.sock"), nonce });
    return server;
  });
  const importBindings = async (rows: Parameters<BindingStore["import"]>[0]) =>
    fence.frozen
      ? { type: "imported", added: 0, kept: 0, invalid: 0, frozen: true }
      : { type: "imported", ...(await store.import(rows)), frozen: false };
  return {
    session,
    endpoint: { socket: join(socketRoot, "r.sock"), nonce },
    frozen: () => fence.frozen,
    setFence: async (on: boolean) => {
      if (on) await fence.freeze();
      else fence.thaw();
    },
    importBindings,
    current: () => ({
      importBindings: (
        rows: Parameters<BindingStore["import"]>[0],
        _timeout?: number
      ) => store.import(rows),
    }),
    ready: async (_after?: number) => {
      await starting;
      await session.call("runner.describe", {}, { wait: true });
    },
    stop: async () => {
      for (const host of hosts.values())
        if (host.exitCode === null) {
          const exited = once(host, "exit");
          host.kill();
          await exited;
        }
      fence.thaw();
      session.close();
      (await starting).close();
      rmSync(socketRoot, { recursive: true, force: true });
      const index = envScopes.indexOf(environment);
      if (index >= 0) envScopes.splice(index, 1);
      if (envScopes.length) applyEnvironment();
      else process.env = baseEnv;
    },
  };
}
