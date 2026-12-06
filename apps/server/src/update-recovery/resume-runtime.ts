import {
  readResumeReceipt,
  settleResumeReceiptEntry,
  type ResumeReceipt,
} from "./resume-receipt.js";

type Entry = ResumeReceipt["agents"][number];

/** The file owns intent until each conditional DB claim/start reaches an outcome. */
export function createUpdateResumeRecovery(deps: {
  file: string;
  hold(entries: Entry[]): Promise<void>;
  resume(entry: Entry): Promise<void>;
  log: {
    warn(object: object, message: string): void;
    error(object: object, message: string): void;
  };
}) {
  let receipt: ResumeReceipt | undefined;
  let listening = false;
  let closed = false;
  let running: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function drain(): Promise<void> {
    if (running) return running;
    if (!listening || closed || !receipt) return Promise.resolve();
    clearTimeout(retry);
    retry = undefined;
    running = (async () => {
      while (receipt?.agents.length && !closed) {
        const entry = receipt.agents[0];
        await deps.resume(entry);
        await settleResumeReceiptEntry(deps.file, receipt.transactionId, entry);
        receipt.agents.shift();
        await deps.hold(receipt.agents);
      }
      if (!receipt?.agents.length) receipt = undefined;
    })()
      .catch((error) => {
        deps.log.error(
          { err: error },
          "Update resume intent retained for the next ready start"
        );
        if (!closed) {
          retry = setTimeout(() => {
            void drain();
          }, 1000);
          retry.unref?.();
        }
      })
      .finally(() => {
        running = undefined;
        if (!retry && !closed && listening && receipt?.agents.length)
          void drain();
      });
    return running;
  }

  return {
    async load() {
      // Eligibility is the exact row timestamp, not elapsed time or boot speed.
      const result = await readResumeReceipt(deps.file, { maxAgeMs: Infinity });
      if (result.status === "rejected")
        deps.log.warn(
          { reason: result.reason },
          "Set aside an uncertain update resume receipt"
        );
      if (result.status !== "ok" || closed) return;
      receipt = result.receipt;
      await deps.hold(receipt.agents);
    },
    pending: () => Boolean(receipt?.agents.length),
    /** Called after every normal HTTP listener has successfully opened. */
    start() {
      listening = true;
      return drain();
    },
    close() {
      closed = true;
      clearTimeout(retry);
    },
  };
}
