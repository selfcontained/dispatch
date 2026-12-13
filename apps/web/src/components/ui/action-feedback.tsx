import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertCircle, CheckCircle2 } from "lucide-react";

import { Button, type ButtonProps } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";

/** Shared easing matching the approved wizard choreography (`wizard.tsx`). */
export const ACTION_EASE: [number, number, number, number] = [0.32, 0.72, 0, 1];

export type ActionFeedbackPhase =
  | "idle"
  | "pending"
  | "progress"
  | "done"
  | "failed";

export type ActionFeedbackState =
  | { phase: "idle" }
  | {
      phase: "pending";
      label: string;
      step?: number | null;
      totalSteps?: number;
    }
  | {
      phase: "progress";
      label: string;
      /** Zero-based current step when discrete steps are reported. */
      step?: number | null;
      totalSteps?: number;
      /** Determinate percentage (0–100) when known; omitted for indeterminate. */
      percent?: number | null;
    }
  | { phase: "done"; label: string }
  | { phase: "failed"; label: string; onRetry?: () => void };

export type ActionFeedbackRunOptions<T> = {
  /** Short text shown on the same frame as the click. */
  pendingLabel: string;
  /** Optional discrete step indicator to show during pending. */
  step?: number | null;
  totalSteps?: number;
  /** Short text shown on completion (for request/response actions). */
  doneLabel?: string | ((result: T) => string | null | undefined);
  /** Override hook-level holdPendingUntilServer for this run. */
  holdPendingUntilServer?: boolean;
};

function stateSignature(
  state: ActionFeedbackState | null | undefined,
  version: string | number | null | undefined
): string {
  const v = version ?? "";
  if (!state || state.phase === "idle") return `idle|${v}`;
  if (state.phase === "progress") {
    return `progress:${state.label}:${state.step ?? ""}:${state.percent ?? ""}|${v}`;
  }
  return `${state.phase}:${state.label}|${v}`;
}

/**
 * Unified state machine for long-running UI actions:
 * same-frame `pending` on click → server-driven `progress` → clear `done` or
 * `failed` with one retry action. Uses zero timers and zero polling.
 */
export function useActionFeedback(options?: {
  /** Authoritative state derived from server queries / SSE events. */
  server?: ActionFeedbackState | null;
  /**
   * When true, keep the local `pending` state alive after the trigger promise
   * resolves until the server state or `serverVersion` advances. Prevents the
   * silent gap between a 202/start POST and the follow-up SSE/refetch.
   */
  holdPendingUntilServer?: boolean;
  /** Any opaque server token (operation id, timestamp, phase) whose change proves the server advanced. */
  serverVersion?: string | number | null;
  /** Optional error formatter (defaults to `errorMessage`). */
  formatError?: (error: unknown) => string;
}) {
  const server = options?.server ?? null;
  const holdDefault = options?.holdPendingUntilServer ?? false;
  const serverVersion = options?.serverVersion;
  const formatError = options?.formatError ?? errorMessage;
  const currentSig = stateSignature(server, serverVersion);

  const [local, setLocal] = useState<ActionFeedbackState>({ phase: "idle" });
  const inFlightRef = useRef(false);
  const runIdRef = useRef(0);
  const startedSigRef = useRef<string | null>(null);
  const failedSigRef = useRef<string | null>(null);
  const serverPhaseRef = useRef(server?.phase);
  serverPhaseRef.current = server?.phase;
  const holdActiveRef = useRef(false);
  const mountedRef = useRef(true);
  const latestSigRef = useRef(currentSig);
  latestSigRef.current = currentSig;
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Once the server moves on from the snapshot captured at click time, hand
  // off cleanly from local pending/done to the authoritative server state.
  const serverAdvanced =
    startedSigRef.current !== null && currentSig !== startedSigRef.current;

  useEffect(() => {
    if (local.phase !== "pending") return;
    if (
      serverAdvanced &&
      (!inFlightRef.current ||
        server?.phase === "progress" ||
        server?.phase === "done" ||
        server?.phase === "failed")
    ) {
      holdActiveRef.current = false;
      startedSigRef.current = null;
      setLocal({ phase: "idle" });
    }
  }, [local.phase, serverAdvanced, server?.phase]);

  // A local failure (a lost or timed-out request) gives way once the server
  // shows the action running or finished after all.
  const failureSuperseded =
    local.phase === "failed" &&
    currentSig !== failedSigRef.current &&
    (server?.phase === "progress" || server?.phase === "done");

  useEffect(() => {
    if (failureSuperseded) setLocal({ phase: "idle" });
  }, [failureSuperseded]);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    inFlightRef.current = false;
    holdActiveRef.current = false;
    startedSigRef.current = null;
    setLocal({ phase: "idle" });
  }, []);

  const run = useCallback(
    async <T,>(
      fn: () => Promise<T>,
      runOptions: ActionFeedbackRunOptions<T>
    ): Promise<T | undefined> => {
      const id = ++runIdRef.current;
      const hold = runOptions.holdPendingUntilServer ?? holdDefault;
      inFlightRef.current = true;
      holdActiveRef.current = hold;
      const startSig = latestSigRef.current;
      startedSigRef.current = startSig;
      // Same-frame pending transition on click.
      setLocal({
        phase: "pending",
        label: runOptions.pendingLabel,
        step: runOptions.step,
        totalSteps: runOptions.totalSteps,
      });
      try {
        const result = await fn();
        if (!mountedRef.current || runIdRef.current !== id) return result;
        inFlightRef.current = false;
        const doneLabel =
          typeof runOptions.doneLabel === "function"
            ? runOptions.doneLabel(result)
            : runOptions.doneLabel;
        if (doneLabel) {
          holdActiveRef.current = false;
          startedSigRef.current = null;
          setLocal({ phase: "done", label: doneLabel });
        } else if (hold) {
          if (latestSigRef.current !== startedSigRef.current) {
            holdActiveRef.current = false;
            startedSigRef.current = null;
            setLocal({ phase: "idle" });
          }
          // Otherwise stay in `pending` until server state/version advances.
        } else {
          startedSigRef.current = null;
          setLocal({ phase: "idle" });
        }
        return result;
      } catch (error) {
        if (!mountedRef.current || runIdRef.current !== id) return undefined;
        inFlightRef.current = false;
        holdActiveRef.current = false;
        startedSigRef.current = null;
        // The server already moved on: the action did start.
        const phase = serverPhaseRef.current;
        if (
          latestSigRef.current !== startSig &&
          (phase === "progress" || phase === "done")
        ) {
          setLocal({ phase: "idle" });
          return undefined;
        }
        failedSigRef.current = latestSigRef.current;
        setLocal({
          phase: "failed",
          label: formatErrorRef.current(error),
          onRetry: () => {
            void run(fn, runOptions);
          },
        });
        return undefined;
      }
    },
    [holdDefault]
  );

  // Resolve effective state: local pending wins on click until the server
  // advances; local failed/done wins over an idle server; active server
  // progress/done/failed wins once observed.
  let state: ActionFeedbackState;
  if (local.phase === "pending") {
    if (serverAdvanced && server && server.phase !== "idle") {
      state = server;
    } else if (
      serverAdvanced &&
      !inFlightRef.current &&
      holdActiveRef.current
    ) {
      state = server ?? { phase: "idle" };
    } else {
      state = local;
    }
  } else if (local.phase === "failed") {
    state = failureSuperseded && server ? server : local;
  } else if (local.phase === "done") {
    state =
      server && (server.phase === "progress" || server.phase === "failed")
        ? server
        : local;
  } else {
    state = server ?? { phase: "idle" };
  }

  return {
    state,
    isBusy: state.phase === "pending" || state.phase === "progress",
    run,
    reset,
  };
}

/*
 * Presentation: nothing here changes a row's or card's height. Status takes
 * the secondary line that is already there, progress is drawn on the bottom
 * edge inside existing padding, and buttons reserve their widest label.
 */

export type ActionLineTone =
  | "neutral"
  | "info"
  | "success"
  | "warning"
  | "danger";

const LINE_TONE: Record<ActionLineTone, string> = {
  neutral: "text-muted-foreground",
  info: "text-info-ink",
  success: "text-success-ink",
  warning: "text-warning-ink",
  danger: "text-danger",
};

/**
 * One fixed-height line that cross-fades between what is at rest (`rest`)
 * and what an action is doing (`state`). `action` is a short inline control
 * such as "Details", kept beside the truncated text.
 */
export function ActionLine({
  state,
  rest,
  restKey = "rest",
  tone = "neutral",
  action,
  className,
  lines = 1,
  "data-testid": testId,
}: {
  state?: ActionFeedbackState;
  rest?: ReactNode;
  /** Changes when `rest` says something new, so it cross-fades. */
  restKey?: string;
  /** Tone of `rest`. */
  tone?: ActionLineTone;
  action?: ReactNode;
  className?: string;
  lines?: 1 | 2;
  "data-testid"?: string;
}): JSX.Element {
  const reduced = useReducedMotion();
  const active = state && state.phase !== "idle" ? state : null;
  const busy = active?.phase === "pending" || active?.phase === "progress";
  const failed = active ? active.phase === "failed" : tone === "danger";
  const shownTone: ActionLineTone = !active
    ? tone
    : busy
      ? "info"
      : active.phase === "done"
        ? "success"
        : "danger";
  // Digits don't key the swap: "2 of 4" → "3 of 4" updates in place.
  const key = active
    ? `${active.phase}:${active.label.replace(/\d+/g, "#")}`
    : restKey;
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-2 text-body-sm",
        lines === 2 ? "h-[2lh]" : "h-[1lh]",
        className
      )}
    >
      <span
        role={failed ? "alert" : "status"}
        data-testid={testId}
        data-action-phase={active?.phase ?? "idle"}
        className={cn(
          "relative min-w-0 overflow-hidden",
          lines === 2 ? "h-[2lh] flex-1" : "h-[1lh]"
        )}
      >
        <AnimatePresence initial={false} mode="popLayout">
          <motion.span
            key={key}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: -8 }}
            transition={{ duration: 0.2, ease: ACTION_EASE }}
            className={cn(
              "flex max-w-full gap-1.5",
              lines === 2 ? "h-[2lh] items-start" : "h-[1lh] items-center",
              LINE_TONE[shownTone]
            )}
          >
            {busy && <Spinner className="size-3 shrink-0 text-info" />}
            {active?.phase === "done" && (
              <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
            )}
            {active?.phase === "failed" && (
              <AlertCircle className="size-3 shrink-0" aria-hidden="true" />
            )}
            <span
              className={cn(
                "min-w-0",
                lines === 2 ? "whitespace-normal break-words" : "truncate"
              )}
            >
              {active ? active.label : rest}
            </span>
          </motion.span>
        </AnimatePresence>
      </span>
      {action ? (
        <span className="relative z-sticky flex shrink-0 items-center">
          {action}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A 2px bar on the bottom edge of the nearest positioned ancestor, or inline
 * in a reserved action row. Determinate when the server reports a
 * percent or a step; otherwise a gentle sweep.
 */
export function ActionBar({
  state,
  label,
  placement = "edge",
}: {
  state: ActionFeedbackState;
  label: string;
  placement?: "edge" | "inline";
}): JSX.Element {
  const reduced = useReducedMotion();
  const busy = state.phase === "pending" || state.phase === "progress";
  let value: number | null = null;
  if (state.phase === "progress" && typeof state.percent === "number") {
    value = state.percent;
  } else if (busy && state.totalSteps && typeof state.step === "number") {
    // Halfway into the reported step: steps aren't measured any finer.
    value = ((state.step + 0.5) / state.totalSteps) * 100;
  }
  const percent = value === null ? null : Math.max(0, Math.min(100, value));
  return (
    <AnimatePresence>
      {busy && (
        <motion.span
          role="progressbar"
          aria-label={label}
          {...(percent === null
            ? {}
            : {
                "aria-valuemin": 0,
                "aria-valuemax": 100,
                "aria-valuenow": Math.round(percent),
              })}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2, ease: ACTION_EASE }}
          className={cn(
            "pointer-events-none block h-0.5 overflow-hidden rounded-full bg-muted",
            placement === "inline"
              ? "relative w-full"
              : "absolute inset-x-3 bottom-0"
          )}
        >
          {percent !== null ? (
            <span
              className="block h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none"
              style={{ width: `${percent}%` }}
            />
          ) : reduced ? (
            <span className="block h-full w-full rounded-full bg-primary/line-strong" />
          ) : (
            <motion.span
              className="block h-full w-2/5 rounded-full bg-primary"
              initial={{ x: "0%" }}
              animate={{ x: "150%" }}
              transition={{
                duration: 1.4,
                repeat: Infinity,
                repeatType: "reverse",
                ease: ACTION_EASE,
              }}
            />
          )}
        </motion.span>
      )}
    </AnimatePresence>
  );
}

/**
 * A button that keeps one width whatever it says: every label it can show is
 * laid in the same grid cell. With no `label` it holds its space, unseen.
 */
export function ActionButton({
  label,
  labels,
  className,
  disabled,
  size = "sm",
  ...props
}: Omit<ButtonProps, "children"> & {
  label: string | null;
  /** Every label this button can show. */
  labels: string[];
}): JSX.Element {
  const hidden = label === null;
  return (
    <Button
      type="button"
      size={size}
      {...props}
      disabled={disabled || hidden}
      aria-hidden={hidden || undefined}
      className={cn("shrink-0", hidden && "invisible", className)}
    >
      <span className="grid justify-items-center">
        <span className="col-start-1 row-start-1">{label ?? labels[0]}</span>
        {labels.map((other) => (
          // Drawn from an attribute, so sizers add no text to the page.
          <span
            key={other}
            aria-hidden="true"
            data-label={other}
            className="invisible col-start-1 row-start-1 after:content-[attr(data-label)]"
          />
        ))}
      </span>
    </Button>
  );
}

/** Logs, commands and long errors: behind "Details", over the page. */
export function ActionDetails({
  title,
  label = "Details",
  testId,
  children,
}: {
  title: string;
  label?: string;
  testId?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="inline"
          className="text-body-sm text-info hover:underline"
          data-testid={testId}
        >
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent size="md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">{children}</DialogBody>
      </DialogContent>
    </Dialog>
  );
}
