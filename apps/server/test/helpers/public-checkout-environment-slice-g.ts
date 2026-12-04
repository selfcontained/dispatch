import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach } from "vitest";
import {
  applied,
  pathFromWire,
  sessionFromWire,
} from "@dispatch/runner-protocol/contract";
import type { CheckoutSession } from "@dispatch/runner-host";
import { startPublicRunner } from "./public-runner.js";
// Locate the controller executable before a test deliberately restricts its PATH.
const bun =
  process.env.BUN_BINARY ??
  execFileSync("/usr/bin/which", ["bun"], { encoding: "utf8" }).trim();
const active: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of active.splice(0).reverse()) await stop();
});
/** Explicit child environment for app tests of service PATH and Git failure handling. */
export async function checkoutEnvironment(
  agent: Partial<CheckoutSession> | undefined,
  env: Record<string, string> = {}
) {
  const home = await mkdtemp("/tmp/app-env-checkout-g-");
  const previous = process.env.BUN_BINARY;
  process.env.BUN_BINARY = bun;
  let runner: Awaited<ReturnType<typeof startPublicRunner>>;
  try {
    runner = await startPublicRunner({
      env: { HOME: home, PATH: process.env.PATH!, ...env },
      agents: [],
    });
  } catch (error) {
    await rm(home, { recursive: true, force: true });
    throw error;
  } finally {
    if (previous === undefined) delete process.env.BUN_BINARY;
    else process.env.BUN_BINARY = previous;
  }
  active.push(async () => {
    await runner.stop();
    await rm(home, { recursive: true, force: true });
  });
  if (agent?.id && agent.cwd)
    applied(
      await runner.lifecycle.connection()!.call("workspace.prepare", {
        session: sessionFromWire(agent.id),
        source: { directory: pathFromWire(agent.cwd) },
        copyIgnored: [],
        installDependencies: false,
      })
    );
  return { child: () => runner.lifecycle.connection()! };
}
