/**
 * While the server is starting, its registered runners (the local child and
 * enrolled runners reconnecting) are not yet `ready`. A call that needs one
 * during that window waits for it, up to the window's end, instead of failing
 * on a runner that is about to arrive. Then the call runs as usual, so a runner
 * that never came up gives the normal typed unavailable error. Outside the
 * window nothing waits: an offline runner keeps failing fast.
 */
export const RUNNER_STARTUP_WAIT_MS = 5_000;
const POLL_MS = 25;

let windowEnds = 0;

/** The server opens this once, as it starts supervising its runners. */
export function openRunnerStartupWindow(
  now = Date.now(),
  waitMs = RUNNER_STARTUP_WAIT_MS
): void {
  windowEnds = now + waitMs;
}

type Connected = { connection: { state: string } };

/**
 * `first` as resolved now; while the window is open and it is not ready,
 * `methods` wait (re-resolving, since a runner may only exist once it has
 * come up) and then run on the runner as resolved at that point, which every
 * later call through this object reuses.
 */
export function waitsForStartup<T extends Connected>(
  first: T,
  resolve: () => T,
  registered: boolean,
  methods: readonly string[]
): T {
  if (!registered || Date.now() >= windowEnds || ready(first) !== false)
    return first;
  // Settled once, then every call uses that one runner: an adapter can hold
  // per-connection state (an enrolled archive's epoch binding).
  let settled: Promise<T> | undefined;
  return new Proxy(first, {
    get(target, property, receiver) {
      if (typeof property !== "string" || !methods.includes(property))
        return Reflect.get(target, property, receiver);
      return async (...args: unknown[]) => {
        // Describing a runner never needs it connected.
        const runner =
          args[0] === "runner.describe"
            ? target
            : await (settled ??= started(resolve));
        return Reflect.apply(
          Reflect.get(runner, property) as (...a: unknown[]) => unknown,
          runner,
          args
        );
      };
    },
  });
}

/** False only for a runner known not to be ready yet; unknown is no wait. */
function ready(runner: Connected): boolean | undefined {
  try {
    return runner.connection.state === "ready";
  } catch {
    return undefined;
  }
}

async function started<T extends Connected>(resolve: () => T): Promise<T> {
  let runner = resolve();
  while (ready(runner) === false && Date.now() < windowEnds) {
    await new Promise((done) =>
      setTimeout(done, Math.min(POLL_MS, Math.max(1, windowEnds - Date.now())))
    );
    runner = resolve();
  }
  return runner;
}
