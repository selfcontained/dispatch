import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import type { BadgeTone } from "@/components/ui/badge";
import { SettingsGroup } from "./settings-layout";
import { UpdateProgressCard } from "./update-progress-card";
type Tint = "info" | "success" | "warning" | "neutral";
type StepKind = "ok" | "fail" | "undo" | "info";
const FROM = "2.1.2";
const TO = "2.1.4";
const PACKAGE_MB = 96.4;

// Simulated timeline, ms from page load. The restart window is ~26s.
const T = {
  press: 1500,
  check: 1500,
  download: 3000,
  extract: 10000,
  prepare: 12500,
  stop: 15500,
  down: 17500,
  slow: 17500 + 15000, // sim threshold; production would be ~2 min
  reconnect: 43500,
  outcome: 45000,
};

type Outcome = "success" | "rollback";
type Phase =
  | "idle"
  | "check"
  | "download"
  | "extract"
  | "prepare"
  | "stop"
  | "down"
  | "reconnected"
  | "success"
  | "rollback"
  | "failed"
  | "unknown"
  | "current";

function phaseAt(ms: number, outcome: Outcome): Phase {
  if (ms >= T.outcome) return outcome;
  if (ms >= T.reconnect) return "reconnected";
  if (ms >= T.down) return "down";
  if (ms >= T.stop) return "stop";
  if (ms >= T.prepare) return "prepare";
  if (ms >= T.extract) return "extract";
  if (ms >= T.download) return "download";
  if (ms >= T.check) return "check";
  return "idle";
}

/** Uneven, believable download curve with a short stall near 40%. */
function downloadPercent(ms: number): number {
  const t = Math.min(
    1,
    Math.max(0, (ms - T.download) / (T.extract - T.download - 300))
  );
  const stalled =
    t < 0.38 ? t : t < 0.48 ? 0.38 + (t - 0.38) * 0.25 : t - 0.075;
  return Math.min(100, Math.round((stalled / 0.925) * 100));
}

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface View {
  title: string;
  tint: Tint;
  badge?: { tone: BadgeTone; text: string };
  status: string;
  detail: string;
  percent?: number;
}

function viewFor(phase: Phase, ms: number): View {
  const down = ms - T.down;
  const pct = downloadPercent(ms);
  switch (phase) {
    case "idle":
      return {
        title: "Update available",
        tint: "info",
        status: "",
        detail: "",
      };
    case "current":
      return { title: "Up to date", tint: "info", status: "", detail: "" };
    case "check":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Checking release",
        detail: `Dispatch ${TO}`,
      };
    case "download":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Downloading",
        percent: pct,
        detail: `${((pct / 100) * PACKAGE_MB).toFixed(1)} of ${PACKAGE_MB} MB`,
      };
    case "extract":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Extracting",
        detail: "Unpacking the app",
      };
    case "prepare":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Preparing server",
        detail: "Saving a restore point",
      };
    case "stop":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Stopping server",
        detail: "This page will go offline briefly",
      };
    case "down":
      return ms >= T.slow
        ? {
            title: "Updating Dispatch",
            tint: "info",
            status: "Still reconnecting",
            detail: `Offline ${clock(down)} · retrying`,
          }
        : {
            title: "Updating Dispatch",
            tint: "info",
            status: "Restarting · reconnecting",
            detail: `Offline ${clock(down)}`,
          };
    case "reconnected":
      return {
        title: "Updating Dispatch",
        tint: "info",
        status: "Reconnected",
        detail: "Reading update result",
      };
    case "success":
      return {
        title: `Updated to ${TO}`,
        tint: "success",
        badge: { tone: "success", text: "Updated" },
        status: `Server running ${TO}`,
        detail: `Took ${clock(T.reconnect - T.check)}`,
      };
    case "rollback":
      return {
        title: `Still on ${FROM}`,
        tint: "warning",
        badge: { tone: "warning", text: "Rolled back" },
        status: "Health check failed",
        detail: `${FROM} restored · nothing lost`,
      };
    case "failed":
      return {
        title: `Update didn't start`,
        tint: "neutral",
        badge: { tone: "danger", text: "Failed" },
        status: "Download failed",
        detail: `Still on ${FROM} · nothing changed`,
      };
    case "unknown":
      return {
        title: `Running ${TO}`,
        tint: "neutral",
        badge: { tone: "neutral", text: "No result" },
        status: "Result not reported",
        detail: "Restore step unconfirmed",
      };
  }
}

function stepsFor(phase: Phase): [StepKind, string][] {
  switch (phase) {
    case "success":
      return [
        ["ok", "Backup verified"],
        ["ok", "App replaced"],
        ["ok", "Health check passed"],
        ["ok", "Service restored"],
      ];
    case "rollback":
      return [
        ["ok", "Backup verified"],
        ["ok", "App replaced"],
        ["fail", "Health check failed: no response on :6767"],
        ["undo", `Restored ${FROM} from backup`],
        ["ok", "Service restored"],
      ];
    case "failed":
      return [["fail", "Connection reset at 41%"]];
    case "unknown":
      return [["info", "No update record matched this attempt"]];
    default:
      return [];
  }
}

function useSimClock(running: boolean): [number, (from: number) => void] {
  const [ms, setMs] = useState(0);
  const start = useRef(performance.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setMs(performance.now() - start.current), 100);
    return () => clearInterval(id);
  }, [running]);
  return [
    ms,
    (from: number) => {
      start.current = performance.now() - from;
      setMs(from);
    },
  ];
}

/** Dev-only timeline. Uses the production card; all input values are simulated. */
export function RestartDesignPreview(): JSX.Element {
  const params = new URLSearchParams(window.location.search);
  const [outcome, setOutcome] = useState<Outcome>(
    params.get("run") === "rollback" ? "rollback" : "success"
  );
  const [fixed, setFixed] = useState<Phase | null>(
    params.get("state") === "failed"
      ? "failed"
      : params.get("state") === "unknown"
        ? "unknown"
        : "idle"
  );
  const [ms, restart] = useSimClock(fixed === null);
  const phase = fixed ?? phaseAt(ms, outcome);
  const view = viewFor(phase, ms);
  const play = (next: Outcome) => {
    setOutcome(next);
    setFixed(null);
    restart(T.check);
  };
  const done = () =>
    setFixed(phase === "success" || phase === "unknown" ? "current" : "idle");
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border px-3 py-2">
        <span className="mr-auto text-label-sm text-muted-foreground">
          Simulated · design preview
        </span>
        <Button size="sm" variant="secondary" onClick={() => play("success")}>
          Run: success
        </Button>
        <Button size="sm" variant="secondary" onClick={() => play("rollback")}>
          Run: rollback
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setFixed("failed")}>
          Failed
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setFixed("unknown")}>
          No result
        </Button>
      </div>
      <SettingsGroup title="Dispatch update">
        <UpdateProgressCard
          view={{
            ...view,
            phase,
            from: FROM,
            target: TO,
            elapsed: clock(ms - T.check),
            results: stepsFor(phase),
            ...(phase === "failed"
              ? { failedSegment: "download" as const }
              : {}),
          }}
          onDone={done}
          onCheck={() => setFixed("idle")}
          onUpdate={() => play(outcome)}
        />
      </SettingsGroup>
      <SettingsGroup title="Current version">
        <Panel className="space-y-3 p-5">
          <p className="font-mono text-heading-lg">
            v{["success", "unknown", "current"].includes(phase) ? TO : FROM}
          </p>
          <details className="text-body-sm text-muted-foreground">
            <summary>Pre-v2 recovery backup</summary>
            <p className="pt-2">Saved before the v2 upgrade</p>
          </details>
        </Panel>
      </SettingsGroup>
    </div>
  );
}
