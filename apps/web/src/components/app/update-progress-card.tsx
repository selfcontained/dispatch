import { Check, RotateCcw, X } from "lucide-react";
import { useRef, type ReactNode } from "react";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export type UpdateProgressPhase =
  | "idle"
  | "current"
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
  | "unknown";
type Phase = UpdateProgressPhase;
type Segment = "download" | "extract" | "prepare" | "stop" | "restart";
type SegState = "pending" | "active" | "done" | "failed" | "rolledback";
type Tint = "info" | "success" | "warning" | "neutral";
export type UpdateProgressView = {
  phase: Phase;
  title: string;
  from: string;
  target: string;
  status: string;
  detail: string;
  elapsed: string;
  percent?: number;
  completedSteps?: number;
  failedSegment?: Segment;
  tint: Tint;
  badge?: { tone: BadgeTone; text: string };
  results: [StepKind, string][];
};
const SEGMENTS: { id: Segment; label: string; grow: number }[] = [
  { id: "download", label: "Download", grow: 3 },
  { id: "extract", label: "Extract", grow: 1.3 },
  { id: "prepare", label: "Prepare", grow: 1.3 },
  { id: "stop", label: "Stop", grow: 1 },
  { id: "restart", label: "Restart", grow: 3.4 },
];

function segmentStates(
  phase: Phase,
  failedSegment?: Segment
): Record<Segment, SegState> {
  const order: Segment[] = [
    "download",
    "extract",
    "prepare",
    "stop",
    "restart",
  ];
  const activeIndex: Record<Phase, number> = {
    idle: -1,
    check: -1,
    download: 0,
    extract: 1,
    prepare: 2,
    stop: 3,
    down: 4,
    reconnected: 4,
    success: 5,
    rollback: 4,
    failed: -1,
    unknown: -1,
    current: -1,
  };
  const at = activeIndex[phase];
  return Object.fromEntries(
    order.map((id, i) => {
      if (phase === "failed" && id === failedSegment) return [id, "failed"];
      if (phase === "rollback" && i === 4) return [id, "rolledback"];
      if (phase === "unknown" && i === 4) return [id, "pending"];
      return [id, i < at ? "done" : i === at ? "active" : "pending"];
    })
  ) as Record<Segment, SegState>;
}

const FILL: Record<Tint, string> = {
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  neutral: "bg-muted-foreground/dense",
};

const STYLE = `
@keyframes rsp-sweep { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
@keyframes rsp-breathe { 0%,100% { opacity: .55; } 50% { opacity: 1; } }
@keyframes rsp-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
.rsp-sweep { animation: rsp-sweep 1.5s cubic-bezier(.45,0,.35,1) infinite; }
.rsp-breathe { animation: rsp-breathe 1.4s ease-in-out infinite; }
.rsp-in { animation: rsp-in 220ms ease-out both; }
.rsp-hatch { background-image: repeating-linear-gradient(135deg, hsl(var(--info) / .55) 0 4px, transparent 4px 8px); }
@media (prefers-reduced-motion: reduce) {
  .rsp-sweep, .rsp-breathe, .rsp-in { animation: none !important; }
  .rsp-sweep { display: none; }
  .rsp-root [data-seg="restart"] > div:nth-child(2) { background-image: repeating-linear-gradient(135deg, hsl(var(--info) / .55) 0 4px, transparent 4px 8px); }
  .rsp-root * { transition-duration: 1ms !important; }
}
.rsp-root[data-reduce] .rsp-sweep { display: none; }
  .rsp-root[data-reduce] [data-seg="restart"] > div:nth-child(2) { background-image: repeating-linear-gradient(135deg, hsl(var(--info) / .55) 0 4px, transparent 4px 8px); }
.rsp-root[data-reduce] .rsp-breathe, .rsp-root[data-reduce] .rsp-in { animation: none; }
.rsp-root[data-reduce] * { transition-duration: 1ms !important; }
`;

function Track({
  phase,
  tint,
  percent,
  reduce,
  completedSteps,
  failedSegment,
}: {
  phase: Phase;
  tint: Tint;
  percent?: number;
  reduce: boolean;
  completedSteps?: number;
  failedSegment?: Segment;
}) {
  const states = segmentStates(phase, failedSegment);
  if (phase === "down" && completedSteps !== undefined) {
    SEGMENTS.slice(0, 4).forEach((segment, index) => {
      states[segment.id] = index < completedSteps ? "done" : "pending";
    });
  }
  return (
    <div
      className="space-y-2"
      role="progressbar"
      aria-label="Update progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={phase === "download" ? percent : undefined}
    >
      <div className="flex h-2 gap-1" aria-hidden="true">
        {SEGMENTS.map((seg, i) => {
          const s = states[seg.id];
          const width =
            s === "done" || s === "failed" || s === "rolledback"
              ? 100
              : s === "active"
                ? seg.id === "download"
                  ? (percent ?? 0)
                  : seg.id === "restart"
                    ? 0
                    : 100
                : 0;
          const color =
            s === "failed"
              ? "bg-danger"
              : s === "rolledback"
                ? "bg-warning"
                : phase === "rollback"
                  ? FILL.neutral
                  : FILL[tint];
          const restartLive = seg.id === "restart" && s === "active";
          return (
            <div
              key={seg.id}
              data-seg={seg.id}
              className="relative overflow-hidden rounded-full bg-foreground/tint"
              style={{ flexGrow: seg.grow, flexBasis: 0 }}
            >
              <div
                className={cn(
                  "absolute inset-y-0 rounded-full transition-[width,background-color] ease-out",
                  "left-0",
                  color,
                  s === "active" &&
                    seg.id !== "download" &&
                    seg.id !== "restart" &&
                    "rsp-breathe"
                )}
                style={{
                  width: `${width}%`,
                  transitionDuration:
                    seg.id === "download" && s === "active" ? "180ms" : "600ms",
                  transitionDelay: phase === "success" ? `${i * 70}ms` : "0ms",
                }}
              />
              {restartLive && (
                <>
                  <div
                    className={cn(
                      "absolute inset-0 bg-info/tint-strong",
                      reduce && "rsp-hatch"
                    )}
                  />
                  <div className="rsp-sweep absolute inset-y-0 left-0 w-2/5 rounded-full bg-gradient-to-r from-transparent via-info to-transparent" />
                </>
              )}
            </div>
          );
        })}
      </div>
      <div className="hidden gap-1 sm:flex">
        {SEGMENTS.map((seg) => {
          const s = states[seg.id];
          return (
            <span
              key={seg.id}
              className={cn(
                "text-label-xs transition-colors duration-300",
                s === "active"
                  ? "text-foreground"
                  : s === "pending"
                    ? "text-muted-foreground/soft"
                    : "text-muted-foreground"
              )}
              style={{ flexGrow: seg.grow, flexBasis: 0 }}
            >
              {seg.label}
            </span>
          );
        })}
      </div>
    </div>
  );
}

// React 18 types lack `inert`; set the attribute directly.
const inert = (on: boolean) =>
  (on ? { inert: "" } : {}) as Record<string, string>;

/** Crossfade slot: stays in layout so siblings never reflow; hidden copies are inert. */
function Fade({
  show,
  delay = 0,
  item,
  className,
  children,
}: {
  show: boolean;
  delay?: number;
  item?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-footer-item={item}
      aria-hidden={!show}
      {...inert(!show)}
      className={cn(
        "flex items-center transition-opacity duration-300 ease-out",
        className,
        show ? "opacity-100" : "pointer-events-none opacity-0"
      )}
      style={{ transitionDelay: show ? `${delay}ms` : "0ms" }}
    >
      {children}
    </div>
  );
}

/** Height animates open and closed via grid rows; content fades with it. */
function Collapse({
  open,
  id,
  children,
}: {
  open: boolean;
  id?: string;
  children: ReactNode;
}) {
  return (
    <div
      id={id}
      {...inert(!open)}
      className="grid transition-[grid-template-rows] duration-300 ease-[cubic-bezier(.2,.7,.2,1)]"
      style={{ gridTemplateRows: open ? "1fr" : "0fr" }}
    >
      <div
        className={cn(
          "min-h-0 overflow-hidden transition-[opacity,transform] duration-300",
          open ? "opacity-100" : "-translate-y-1 opacity-0"
        )}
      >
        {children}
      </div>
    </div>
  );
}

type StepKind = "ok" | "fail" | "undo" | "info";
function StepIcon({ kind }: { kind: StepKind }) {
  const cls = "mt-0.5 size-4 shrink-0";
  if (kind === "ok")
    return <Check className={cn(cls, "text-success")} aria-hidden="true" />;
  if (kind === "fail")
    return <X className={cn(cls, "text-warning")} aria-hidden="true" />;
  if (kind === "undo")
    return (
      <RotateCcw
        className={cn(cls, "text-muted-foreground")}
        aria-hidden="true"
      />
    );
  return (
    <span
      className={cn(cls, "text-center text-muted-foreground")}
      aria-hidden="true"
    >
      ·
    </span>
  );
}

export function UpdateProgressCard({
  view,
  onDone,
  onCheck,
  onUpdate,
  checkPending = false,
}: {
  view: UpdateProgressView;
  onDone: () => void;
  onCheck?: () => void;
  onUpdate?: () => void;
  checkPending?: boolean;
}): JSX.Element {
  const { phase } = view;
  const rest = phase === "idle" || phase === "current";
  const held = useRef(view);
  if (!rest) held.current = view;
  const bodyView = rest ? held.current : view;
  const terminal = ["success", "rollback", "failed", "unknown"].includes(phase);
  const running = !rest && !terminal;
  return (
    <div className="rsp-root" data-phase={phase}>
      <style>{STYLE}</style>
      <Panel className="px-5 pb-0 pt-5" data-testid="update-progress-card">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h3
              key={view.title}
              className="rsp-in text-heading-md"
              role={rest ? "status" : undefined}
            >
              {view.title}
            </h3>
            <p className="font-mono text-body-sm text-muted-foreground">
              {phase === "current" ||
              view.from === view.target ||
              view.target === "Update" ? (
                view.target === "Update" ? (
                  view.from
                ) : (
                  view.target
                )
              ) : (
                <>
                  {view.from} <span aria-hidden="true">→</span>
                  <span className="sr-only">to</span>{" "}
                  <span className={cn(phase === "rollback" && "line-through")}>
                    {view.target === "Update" ? view.from : view.target}
                  </span>
                </>
              )}
            </p>
          </div>
          <div className="grid h-7 shrink-0 items-center justify-items-end [&>*]:col-start-1 [&>*]:row-start-1">
            <Fade show={running}>
              <span
                className="font-mono text-body-md tabular-nums text-muted-foreground"
                aria-label="Elapsed time"
              >
                {view.elapsed}
              </span>
            </Fade>
            <Fade show={terminal} delay={250}>
              {view.badge && (
                <Badge tone={view.badge.tone} dot>
                  {view.badge.text}
                </Badge>
              )}
            </Fade>
          </div>
        </div>
        <Collapse open={!rest}>
          <div className="pt-5">
            <Track
              phase={bodyView.phase}
              tint={bodyView.tint}
              percent={bodyView.percent}
              completedSteps={bodyView.completedSteps}
              failedSegment={bodyView.failedSegment}
              reduce={false}
            />
          </div>
          <div className="pt-5">
            <div className="flex min-h-6 items-center justify-between gap-3">
              <p
                key={bodyView.status}
                className="rsp-in min-w-0 text-body-md"
                role={rest ? undefined : "status"}
                aria-live="polite"
              >
                {bodyView.status}
              </p>
              {bodyView.percent !== undefined && (
                <span className="font-mono text-body-md tabular-nums">
                  {Math.round(bodyView.percent)}%
                </span>
              )}
            </div>
            <p className="font-mono text-body-sm tabular-nums text-muted-foreground">
              {bodyView.detail || " "}
            </p>
          </div>
          <Collapse open={bodyView.results.length > 0}>
            <ul className="space-y-1.5 pt-4 font-mono text-body-sm">
              {bodyView.results.map(([kind, text], i) => (
                <li
                  key={text}
                  className="flex items-start gap-2 transition-opacity duration-300"
                  style={{ transitionDelay: `${300 + i * 60}ms` }}
                >
                  <StepIcon kind={kind} />
                  <span
                    className={cn(
                      kind === "fail" ? "text-warning" : "text-muted-foreground"
                    )}
                  >
                    {text}
                  </span>
                </li>
              ))}
            </ul>
          </Collapse>
        </Collapse>
        <div
          data-footer
          className="mt-5 grid h-16 items-center border-t border-border-subtle [&>*]:col-start-1 [&>*]:row-start-1"
        >
          <Fade show={running} item="running" className="justify-self-start">
            <span className="whitespace-nowrap text-body-sm text-muted-foreground">
              Safe to close this page
            </span>
          </Fade>
          <Fade
            show={terminal}
            delay={450}
            item="done"
            className="justify-self-end"
          >
            <Button variant="secondary" onClick={onDone}>
              Done
            </Button>
          </Fade>
          <Fade
            show={phase === "idle"}
            delay={200}
            item="update"
            className="justify-self-end"
          >
            <Button
              onClick={onUpdate}
              data-testid={
                phase === "idle" ? "mac-app-install-button" : undefined
              }
            >
              Update to {view.target}
            </Button>
          </Fade>
          <Fade
            show={phase === "current"}
            delay={200}
            item="check"
            className="justify-self-end"
          >
            <Button
              variant="secondary"
              onClick={onCheck}
              disabled={checkPending}
              data-testid={
                phase === "current" ? "mac-app-check-button" : undefined
              }
            >
              Check for updates
            </Button>
          </Fade>
        </div>
      </Panel>
    </div>
  );
}
