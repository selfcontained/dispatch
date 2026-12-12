import type { SessionQuota } from "@dispatch/runner-protocol/contract";
import { z } from "zod";
import type { ClientSideConnection } from "@agentclientprotocol/sdk";

const id = z.string().min(1).max(256);
const snapshot = z.object({
  pools: z
    .array(
      z.object({
        poolId: id,
        meters: z
          .array(
            z.object({
              meterId: id,
              status: z.string().nullish(),
              window: z.string().nullish(),
              usedPercent: z.number().nullish(),
              resetsAt: z.string().nullish(),
            })
          )
          .max(128),
      })
    )
    .max(128),
});
const binding = z.object({ poolId: id, meterId: id });
const reset = z.iso.datetime({ offset: true });

/** An authoritative absolute timestamp survives journal replay unchanged. */
function resetTime(value: unknown) {
  const parsed = reset.safeParse(value);
  if (!parsed.success) return undefined;
  const ms = Date.parse(parsed.data);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * One account per ACP connection. A snapshot is a hint to refresh the runner's
 * own account-bound plan, never authority to stop another turn or spend credits.
 * Only a rejected prompt can name the meter that blocked that prompt.
 */
export class ConnectionQuota {
  constructor(private readonly engine: string) {}
  private latest?: z.infer<typeof snapshot>;
  private changedAt?: number;
  private reading?: Promise<unknown>;
  private revision = 0;

  update(value: unknown) {
    this.revision++;
    const parsed = snapshot.safeParse(value);
    if (!parsed.success) return;
    // Snapshots replace each other, including an empty list after sign-out.
    this.latest = parsed.data;
    this.changedAt = Date.now();
  }

  /** Omission keeps the previous reading. Only a snapshot can replace it. */
  takeChange() {
    const at = this.changedAt;
    const status = this.latest;
    this.changedAt = undefined;
    this.latest = undefined;
    const engine = this.engine;
    if (at === undefined || (engine !== "claude" && engine !== "codex"))
      return {};
    // Only the general subscription pool. A model-specific or credit pool
    // can have the same window lengths with entirely different balances.
    const pool = status?.pools.find(
      (p) => p.poolId === (engine === "claude" ? "plan" : "codex")
    );
    const quota: SessionQuota = {
      engine,
      observedAt: new Date(at).toISOString(),
      windows: [],
    };
    for (const meter of pool?.meters ?? []) {
      const kind =
        meter.window === "P7D"
          ? "weekly"
          : meter.window === "PT5H"
            ? "five_hour"
            : undefined;
      const usedPercent = meter.usedPercent;
      if (
        !kind ||
        usedPercent == null ||
        usedPercent < 0 ||
        usedPercent > 100 ||
        quota.windows.some((w) => w.kind === kind)
      )
        continue;
      const resetsAt = resetTime(meter.resetsAt);
      quota.windows.push({ kind, usedPercent, ...(resetsAt && { resetsAt }) });
    }
    return { quota };
  }

  async resetForError(
    data: unknown,
    conn?: Pick<ClientSideConnection, "request">
  ) {
    const direct = resetTime((data as { resetsAt?: unknown })?.resetsAt);
    if (direct) return direct;
    const match = binding.safeParse(data);
    if (!match.success) return;
    const { poolId, meterId } = match.data;
    const lookup = (status?: z.infer<typeof snapshot>) => {
      const meter = status?.pools
        .find((p) => p.poolId === poolId)
        ?.meters.find((m) => m.meterId === meterId);
      const at = meter?.status === "exceeded" && resetTime(meter.resetsAt);
      return at && Date.parse(at) > Date.now() ? at : undefined;
    };
    const pushed = lookup(this.latest);
    if (pushed || !conn || this.reading) return pushed;

    // Missing timestamps are optional. Bound this one fallback read even if
    // the adapter ignores cancellation, and never accumulate pending reads.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const revision = this.revision;
    try {
      this.reading = conn
        .request("quota/status", {}, { cancellationSignal: controller.signal })
        .finally(() => {
          this.reading = undefined;
        });
      const status = await Promise.race([
        this.reading,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, 1000);
        }),
      ]);
      // A push during the read can replace the account or signal sign-out.
      if (status && this.revision === revision) this.update(status);
      return lookup(this.latest);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
