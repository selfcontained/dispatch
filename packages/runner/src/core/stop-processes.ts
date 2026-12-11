import { setTimeout as delay } from "node:timers/promises";

export const STOP_GRACE_MS = 8_000;
const KILL_GRACE_MS = 2_000;

/** One termination policy; platform ports retain their process-identity checks. */
export async function stopSessionProcesses(
  processes: {
    alive(): boolean | Promise<boolean>;
    terminate(): void | Promise<void>;
    kill(): void | Promise<void>;
  },
  force: boolean
) {
  const wait = async (ms: number) => {
    const deadline = Date.now() + ms;
    while ((await processes.alive()) && Date.now() < deadline) await delay(50);
  };
  if (!(await processes.alive())) return;
  if (!force) {
    await processes.terminate();
    await wait(STOP_GRACE_MS);
  }
  if (await processes.alive()) {
    await processes.kill();
    await wait(KILL_GRACE_MS);
  }
  if (await processes.alive()) throw new Error("Agent host did not stop.");
}
