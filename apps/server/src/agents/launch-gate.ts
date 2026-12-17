/**
 * How many engine startups may run at once on one runner, per engine.
 *
 * Starting an engine (spawning its host and completing the ACP handshake)
 * is the expensive part of a launch, and several at once on one machine
 * contend for the engine's shared state: Codex opens SQLite databases and
 * lock files under `~/.codex`, and signs in over the network, in every
 * process. A burst such as a batch of owner reviews then runs every
 * handshake past its deadline at once. Past the limit, launches wait their
 * turn, first come first served. Their startup deadlines only begin once
 * they start.
 */
export const LAUNCH_CONCURRENCY: Readonly<Record<string, number>> = {
  codex: 2,
  claude: 3,
};
export const DEFAULT_LAUNCH_CONCURRENCY = 2;

export type LaunchLane = {
  /** The runner the host starts on. */
  runner: string;
  engine: string;
  agentId: string;
};

type Waiter = {
  agentId: string;
  admit: () => void;
  reject: (error: Error) => void;
};

type Lane = { active: number; waiting: Waiter[] };

export class LaunchGate {
  private readonly lanes = new Map<string, Lane>();

  constructor(
    private readonly limit: (engine: string) => number = (engine) =>
      LAUNCH_CONCURRENCY[engine] ?? DEFAULT_LAUNCH_CONCURRENCY
  ) {}

  /**
   * Run `start` once a slot on the lane's runner and engine is free, and
   * free the slot when it settles. `onWait` hears how many launches were
   * already waiting ahead of this one, only when this one has to wait.
   */
  async run<T>(
    lane: LaunchLane,
    start: () => Promise<T>,
    onWait?: (ahead: number) => void
  ): Promise<T> {
    const key = `${lane.runner}\u0000${lane.engine}`;
    await this.acquire(key, lane, onWait);
    try {
      return await start();
    } finally {
      this.release(key);
    }
  }

  /**
   * Drop the agent's launches that are still waiting: each rejects with the
   * error `reason` makes, and never starts. A launch already running is
   * not affected.
   */
  cancel(agentId: string, reason: () => Error): void {
    for (const lane of this.lanes.values()) {
      const kept: Waiter[] = [];
      for (const waiter of lane.waiting) {
        if (waiter.agentId === agentId) waiter.reject(reason());
        else kept.push(waiter);
      }
      lane.waiting = kept;
    }
    this.prune();
  }

  /** Launches running and waiting on one runner and engine. */
  load(runner: string, engine: string): { active: number; waiting: number } {
    const lane = this.lanes.get(`${runner}\u0000${engine}`);
    return { active: lane?.active ?? 0, waiting: lane?.waiting.length ?? 0 };
  }

  private acquire(
    key: string,
    lane: LaunchLane,
    onWait?: (ahead: number) => void
  ): Promise<void> {
    let state = this.lanes.get(key);
    if (!state) {
      state = { active: 0, waiting: [] };
      this.lanes.set(key, state);
    }
    const limit = Math.max(1, this.limit(lane.engine));
    if (state.active < limit && state.waiting.length === 0) {
      state.active++;
      return Promise.resolve();
    }
    const ahead = state.waiting.length;
    const queued = new Promise<void>((admit, reject) => {
      state.waiting.push({ agentId: lane.agentId, admit, reject });
    });
    onWait?.(ahead);
    return queued;
  }

  private release(key: string): void {
    const state = this.lanes.get(key);
    if (!state) return;
    state.active--;
    const next = state.waiting.shift();
    if (next) {
      state.active++;
      next.admit();
    }
    this.prune();
  }

  private prune(): void {
    for (const [key, lane] of this.lanes)
      if (lane.active === 0 && lane.waiting.length === 0)
        this.lanes.delete(key);
  }
}
