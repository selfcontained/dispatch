import type {
  CallerChannel,
  Runner,
  RunnerSignInEvent,
} from "@dispatch/runner-protocol/contract";

type Entry = {
  abort: AbortController;
  epoch: number;
  opening: boolean;
  channel?: CallerChannel<"runner.signin.watch">;
  detach?: () => void;
};
/** One subscribed report channel per connection epoch; old peers cannot overwrite a replacement. */
export class RunnerSignInReports {
  private readonly entries = new Map<string, Entry>();
  private closed = false;
  constructor(
    private readonly report: (
      runnerId: string,
      event: RunnerSignInEvent
    ) => void | Promise<void>,
    private readonly onError: (error: unknown) => void = () => {},
    private readonly onReset: (runnerId: string) => void = () => {}
  ) {}
  watch(runnerId: string, runner: Runner): void {
    if (this.closed) return;
    const previous = this.entries.get(runnerId);
    if (runner.connection.state !== "ready") {
      this.remove(runnerId);
      return;
    }
    if (
      previous?.epoch === runner.connection.epoch &&
      (previous.opening || previous.channel)
    )
      return;
    this.remove(runnerId);
    this.onReset(runnerId);
    const entry: Entry = {
      abort: new AbortController(),
      epoch: runner.connection.epoch,
      opening: true,
    };
    this.entries.set(runnerId, entry);
    void runner
      .open("runner.signin.watch", {}, { signal: entry.abort.signal })
      .then(({ channel }) => {
        if (
          this.closed ||
          this.entries.get(runnerId) !== entry ||
          runner.connection.epoch !== entry.epoch
        ) {
          channel.close();
          return;
        }
        entry.opening = false;
        entry.channel = channel;
        const offData = channel.onData((event) => {
          if (this.entries.get(runnerId) !== entry) return;
          try {
            void Promise.resolve(this.report(runnerId, event)).catch(
              this.onError
            );
          } catch (error) {
            this.onError(error);
          }
        });
        const offClose = channel.onClose(() => {
          if (this.entries.get(runnerId) === entry) this.remove(runnerId);
        });
        entry.detach = () => {
          offData();
          offClose();
        };
        channel.write({ type: "subscribe" });
      })
      .catch((error) => {
        if (!this.closed && this.entries.get(runnerId) === entry) {
          this.remove(runnerId);
          this.onError(error);
        }
      });
  }
  private remove(runnerId: string): void {
    const entry = this.entries.get(runnerId);
    this.entries.delete(runnerId);
    if (entry) this.onReset(runnerId);
    entry?.abort.abort();
    entry?.detach?.();
    entry?.channel?.close();
  }
  close(): void {
    this.closed = true;
    for (const id of this.entries.keys()) this.remove(id);
  }
}
