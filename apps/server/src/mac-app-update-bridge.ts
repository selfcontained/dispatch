import { readFileSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import * as z from "zod/v4";
import { StateBodySchema } from "./routes/mac-app.js";
import { randomUUID } from "node:crypto";
import type {
  MacAppUpdateAction,
  MacAppUpdateSnapshot,
  MacAppUpdateState,
} from "@dispatch/shared";

import type { PublishUiEvent } from "./server/ui-events.js";

/** Mirrors NativeRecoveryStore's sibling directory, outside backed-up live state. */
export function macAppUpdateProgressPath(root: string): string {
  const resolved = path.resolve(root);
  return path.join(
    path.dirname(resolved),
    `${path.basename(resolved)}-recovery`,
    "app-update-state.json"
  );
}

type ControlStream = Pick<NodeJS.WritableStream, "write" | "end">;

const RecoverySchema = z.object({
  id: z.string().min(1).max(128),
  phase: z.enum([
    "staged",
    "preparing",
    "backedUp",
    "activating",
    "probation",
    "committed",
    "restoring",
    "rolledBack",
    "aborted",
    "recoveryRequired",
  ]),
  oldBuild: z.string().min(1).max(128),
  targetBuild: z.string().min(1).max(128),
  error: z.string().max(8000).nullable().optional(),
});
const HandoffSchema = z.object({
  transactionId: z.string(),
  handled: z.boolean(),
});

/**
 * Relays update commands from the web app to the macOS menu app, and the menu
 * app's update state back. The menu app holds one SSE control connection;
 * a newer connection replaces the older one (the app reconnected or relaunched).
 */
export class MacAppUpdateBridge {
  private control: ControlStream | null = null;
  private state: MacAppUpdateState | null = null;
  private liveTerminal = false;
  private recovery: MacAppUpdateSnapshot["recovery"];

  constructor(
    private readonly publish: PublishUiEvent,
    private readonly statePath?: string
  ) {
    this.reload();
  }

  /** Recovery may not exist on a first launch. Watch its parent for creation,
   * then its directory for atomic file replacements; no filesystem polling. */
  watch(): () => void {
    if (!this.statePath) return () => {};
    const directory = path.dirname(this.statePath);
    let progressWatcher: FSWatcher | null = null;
    const attach = () => {
      if (progressWatcher) return;
      try {
        progressWatcher = watch(directory, (_, filename) => {
          if (
            [
              path.basename(this.statePath!),
              "journal.json",
              "service-handoff.json",
            ].includes(String(filename))
          )
            this.reload();
        });
        progressWatcher.on("error", () => {
          progressWatcher?.close();
          progressWatcher = null;
        });
        this.reload();
      } catch {
        /* The native app creates its recovery directory when needed. */
      }
    };
    const parentWatcher = watch(path.dirname(directory), (_, filename) => {
      if (filename === path.basename(directory)) attach();
    });
    // Progress is best effort and must never take down a healthy server.
    parentWatcher.on("error", () => parentWatcher.close());
    attach();
    return () => {
      parentWatcher.close();
      progressWatcher?.close();
    };
  }

  private readState(): MacAppUpdateState | null {
    if (!this.statePath) return null;
    try {
      const parsed = StateBodySchema.safeParse(
        JSON.parse(readFileSync(this.statePath, "utf8"))
      );
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private reload(): void {
    let recovery: MacAppUpdateSnapshot["recovery"];
    if (this.statePath) {
      const directory = path.dirname(this.statePath);
      try {
        const journal = RecoverySchema.parse(
          JSON.parse(readFileSync(path.join(directory, "journal.json"), "utf8"))
        );
        let serviceRestored = false;
        try {
          const handoff = HandoffSchema.parse(
            JSON.parse(
              readFileSync(path.join(directory, "service-handoff.json"), "utf8")
            )
          );
          serviceRestored =
            handoff.transactionId === journal.id && handoff.handled;
        } catch {
          /* Restoration is unconfirmed until a matching record arrives. */
        }
        recovery = {
          id: journal.id,
          phase: journal.phase,
          oldBuild: journal.oldBuild,
          targetBuild: journal.targetBuild,
          error: journal.error ?? null,
          serviceRestored,
        };
      } catch {
        /* Missing/malformed records are not outcomes. */
      }
    }
    const recoveryChanged =
      JSON.stringify(recovery) !== JSON.stringify(this.recovery);
    this.recovery = recovery;
    const state = this.readState();
    if (!state) {
      if (recoveryChanged) this.changed();
      return;
    }
    // An idle disk snapshot is not evidence that the menu is connected.
    if (
      !this.control &&
      (state.phase === "idle" || state.phase === "downloading")
    ) {
      if (recoveryChanged) this.changed();
      return;
    }
    if (this.control && this.liveTerminal) {
      if (recoveryChanged) this.changed();
      return;
    }
    if (JSON.stringify(state) === JSON.stringify(this.state)) {
      if (recoveryChanged) this.changed();
      return;
    }
    this.state = state;
    this.changed();
  }

  snapshot(): MacAppUpdateSnapshot {
    return {
      connected: this.control !== null,
      state: this.state,
      ...(this.recovery ? { recovery: this.recovery } : {}),
    };
  }

  /** Returns the detach callback for the stream's close event. */
  attach(stream: ControlStream): () => void {
    const previous = this.control;
    this.control = stream;
    previous?.end();
    this.changed();
    return () => {
      if (this.control !== stream) return;
      this.control = null;
      if (this.state?.phase !== "installing") this.state = null;
      this.changed();
    };
  }

  /** Native writes precede its POST; prefer the latest disk record so a delayed
   * request cannot regress a newer recovery-helper step. */
  report(state: MacAppUpdateState): boolean {
    if (!this.control) return false;
    this.liveTerminal =
      state.phase !== "installing" && state.phase !== "downloading";
    if (!this.liveTerminal) state = this.readState() ?? state;
    if (JSON.stringify(this.state) === JSON.stringify(state)) return true;
    this.state = state;
    this.changed();
    return true;
  }

  /** False when no menu app is connected to receive the command. */
  send(action: MacAppUpdateAction): boolean {
    if (!this.control) return false;
    const command = { type: "command", id: randomUUID(), action };
    this.control.write(`data: ${JSON.stringify(command)}\n\n`);
    if (
      this.state &&
      (this.state.phase === "idle" || this.state.phase === "error")
    ) {
      this.state = {
        ...this.state,
        phase: action === "check" ? "checking" : "downloading",
        error: null,
      };
      this.changed();
    }
    return true;
  }

  private changed(): void {
    this.publish({ type: "mac_app.update_changed", update: this.snapshot() });
  }
}
