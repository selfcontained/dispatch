import {
  readResumeReceipt,
  settleResumeReceiptEntry,
  type ResumeReceipt,
} from "./resume-receipt.js";

type Entry = ResumeReceipt["agents"][number];

/** The receipt owns intent; the manager owns the conditional row claim/start. */
export function createUpdateResumeRecovery(deps: {
  file: string;
  localReady(): boolean;
  hold(entries: Entry[]): void | Promise<void>;
  /** Returns after an atomic row claim/start or a definitive user supersession. */
  resume(entry: Entry): Promise<void>;
  log: {
    warn(object: object, message: string): void;
    error(object: object, message: string): void;
  };
}) {
  let receipt: ResumeReceipt | undefined;
  let held: Entry[] = [];
  let enabled = false;
  let closed = false;
  let running: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function drain(): Promise<void> {
    if (running) return running;
    if (!enabled || closed || !deps.localReady() || !receipt)
      return Promise.resolve();
    clearTimeout(retry);
    retry = undefined;
    running = (async () => {
      while (receipt?.agents.length && !closed && deps.localReady()) {
        const entry = receipt.agents[0];
        // A DB compare-and-set prevents a repeated ready event or a crash before
        // the file fsync from launching twice. User changes fail that same guard.
        await deps.resume(entry);
        await settleResumeReceiptEntry(deps.file, receipt.transactionId, entry);
        receipt.agents.shift();
        held = held.filter((candidate) => candidate.id !== entry.id);
        await deps.hold(held);
      }
      if (!receipt?.agents.length) receipt = undefined;
    })()
      .catch((error) => {
        deps.log.error(
          { err: error },
          "Update resume intent retained; retrying when Local is ready"
        );
        // Retry transient DB/filesystem failures without consuming durable intent.
        // This timer never decides eligibility or starts anything while Local is down.
        if (!closed) {
          retry = setTimeout(() => {
            void drain();
          }, 1000);
          retry.unref?.();
        }
      })
      .finally(() => {
        running = undefined;
        if (
          !retry &&
          !closed &&
          enabled &&
          deps.localReady() &&
          receipt?.agents.length
        )
          void drain();
      });
    return running;
  }

  return {
    async load() {
      // Row identity/timestamp, rather than machine speed or how long Local took
      // to recover, determines whether an update-interrupted agent is still wanted.
      const result = await readResumeReceipt(deps.file, { maxAgeMs: Infinity });
      if (result.status === "rejected")
        deps.log.warn(
          { reason: result.reason },
          "Set aside an uncertain update resume receipt"
        );
      if (result.status !== "ok" || closed) return;
      receipt = result.receipt;
      // The manager holds only unchanged running rows; SQL errors must propagate
      // rather than letting restoration silently erase unknown intent.
      held = [...receipt.agents];
      await deps.hold(held);
    },
    pending: () => Boolean(receipt?.agents.length),
    /** Called only once the normal HTTP server is listening. */
    start() {
      enabled = true;
      return drain();
    },
    /** An early ready event cannot resume before restoration and HTTP startup. */
    ready: drain,
    close() {
      closed = true;
      clearTimeout(retry);
    },
  };
}
