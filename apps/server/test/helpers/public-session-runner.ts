/** Real session operations through the same public lifecycle used by the app. */
import { mkdtemp, rm } from "node:fs/promises";
import type { RunnerDirectory } from "@dispatch/runner-host";
import { startPublicRunner } from "./public-runner.js";
import { embeddedBuild } from "../../src/agents/build-identity.js";
import type { localLaunchSettings } from "../../src/agents/acp/launch-env.js";
type Lifecycle = NonNullable<RunnerDirectory["lifecycle"]>;
type Connection = NonNullable<ReturnType<Lifecycle["connection"]>>;
export function startPublicSessionRunner(
  stateRoot: string,
  options: {
    env?: Record<string, string>;
    cwd?: string;
    pool?: Parameters<typeof startPublicRunner>[0]["pool"];
    settings?: ReturnType<typeof localLaunchSettings>;
  } = {}
) {
  let current: Connection | undefined;
  const pending = (async () => {
    const home = await mkdtemp("/tmp/app-session-home-");
    try {
      const fixture = await startPublicRunner({
        stateRoot,
        cwd: options.cwd,
        pool: options.pool,
        build: embeddedBuild,
        env: { HOME: home, PATH: process.env.PATH!, ...options.env },
        launchEnvironment: options.settings && JSON.stringify(options.settings),
      });
      current = fixture.lifecycle.connection();
      if (!current) throw new Error("Public session runner has no connection");
      return { fixture, home };
    } catch (error) {
      await rm(home, { recursive: true, force: true });
      throw error;
    }
  })();
  const connection = async () => {
    const { fixture } = await pending;
    const peer = fixture.lifecycle.connection();
    if (!peer) throw new Error("Public session runner has no connection");
    return peer;
  };
  const session = {
    describe: () => {
      if (!current) throw new Error("Public session runner is not ready");
      return current.describe();
    },
    connection: {
      get state() {
        return current?.connection.state ?? "unavailable";
      },
      get epoch() {
        return current?.connection.epoch ?? 0;
      },
      onChange(listener: Parameters<Connection["connection"]["onChange"]>[0]) {
        let disposed = false;
        let unsubscribe: (() => void) | undefined;
        void pending.then(
          () => {
            if (disposed) return;
            unsubscribe = current!.connection.onChange(listener);
            listener(current!.connection.state);
          },
          () => {}
        );
        return () => {
          disposed = true;
          unsubscribe?.();
        };
      },
    },
    open: async (...args: Parameters<Connection["open"]>) =>
      (await connection()).open(...args),
    call: async (...args: Parameters<Connection["call"]>) =>
      (await connection()).call(...args),
    openStream: async (...args: Parameters<Connection["openStream"]>) =>
      (await connection()).openStream(...args),
  } as Connection;
  return {
    session,
    connection,
    async ready() {
      await pending;
    },
    async stop() {
      const { fixture, home } = await pending;
      try {
        await fixture.stop();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  };
}
const shared = new Map<string, ReturnType<typeof startPublicSessionRunner>>();
export function publicSessionRunnerFor(
  stateRoot: string,
  settings?: ReturnType<typeof localLaunchSettings>,
  pool?: Parameters<typeof startPublicRunner>[0]["pool"]
) {
  let runner = shared.get(stateRoot);
  if (!runner)
    shared.set(
      stateRoot,
      (runner = startPublicSessionRunner(stateRoot, { settings, pool }))
    );
  return runner;
}
export async function stopPublicSessionRunners() {
  const runners = [...shared.values()];
  shared.clear();
  await Promise.all(runners.map((runner) => runner.stop()));
}
