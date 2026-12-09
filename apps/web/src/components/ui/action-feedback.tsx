import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { AlertCircle, CheckCircle2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";

/** Shared easing matching the approved wizard choreography (`wizard.tsx`). */
const ACTION_EASE: [number, number, number, number] = [0.32, 0.72, 0, 1];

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
  | {
      phase: "failed";
      label: string;
      retryLabel?: string;
      onRetry?: () => void;
    };

export type ActionFeedbackRunOptions<T> = {
  /** Short text shown on the same frame as the click. */
  pendingLabel: string;
  /** Optional discrete step indicator to show during pending. */
  step?: number | null;
  totalSteps?: number;
  /** Short text shown on completion (for request/response actions). */
  doneLabel?: string | ((result: T) => string | null | undefined);
  /** Button label on failure (defaults to "Try again"). */
  retryLabel?: string;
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
      startedSigRef.current = latestSigRef.current;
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
        setLocal({
          phase: "failed",
          label: formatErrorRef.current(error),
          retryLabel: runOptions.retryLabel ?? "Try again",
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
    state = server && server.phase === "progress" ? server : local;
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

/**
 * Inline status line for pending, progress, done, or failed states.
 * Never renders a bare spinner — always pairs motion with a concise text line.
 */
export function ActionFeedbackStatus({
  state,
  className,
  "data-testid": testId,
}: {
  state: ActionFeedbackState;
  className?: string;
  "data-testid"?: string;
}): JSX.Element | null {
  const reduced = useReducedMotion();
  if (state.phase === "idle") return null;

  const isBusy = state.phase === "pending" || state.phase === "progress";
  const isDone = state.phase === "done";
  const isFailed = state.phase === "failed";

  return (
    <motion.span
      key={state.phase}
      role={isFailed ? "alert" : "status"}
      aria-live={isFailed ? "assertive" : "polite"}
      data-testid={testId}
      data-action-phase={state.phase}
      initial={reduced ? { opacity: 0 } : { opacity: 0, y: 2 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduced ? 0.12 : 0.2, ease: ACTION_EASE }}
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5 text-body-sm",
        isBusy && "text-info-ink",
        isDone && "text-success-ink",
        isFailed && "text-danger",
        className
      )}
    >
      {isBusy && <Spinner className="size-3.5 shrink-0 text-info" />}
      {isDone && (
        <CheckCircle2
          className="size-3.5 shrink-0 text-success"
          aria-hidden="true"
        />
      )}
      {isFailed && (
        <AlertCircle
          className="size-3.5 shrink-0 text-danger"
          aria-hidden="true"
        />
      )}
      <span className="min-w-0 break-words">{state.label}</span>
    </motion.span>
  );
}

/**
 * Honest progress bar matching the active state:
 * - discrete segments when `totalSteps` is known
 * - determinate fill when `percent` is known
 * - gentle indeterminate pulse when the underlying work has no sub-step signal
 */
export function ActionFeedbackBar({
  state,
  label,
  className,
}: {
  state: ActionFeedbackState;
  label: string;
  className?: string;
}): JSX.Element | null {
  const reduced = useReducedMotion();
  if (state.phase !== "pending" && state.phase !== "progress") return null;

  const totalSteps = state.totalSteps;
  const currentStep = state.step ?? null;
  const percent =
    state.phase === "progress" && typeof state.percent === "number"
      ? Math.max(0, Math.min(100, state.percent))
      : null;

  if (totalSteps && totalSteps > 1) {
    return (
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={totalSteps}
        {...(currentStep === null ? {} : { "aria-valuenow": currentStep })}
        className={cn("flex h-1.5 w-full gap-1", className)}
      >
        {Array.from({ length: totalSteps }, (_, index) => (
          <div
            key={index}
            className={cn(
              "h-full flex-1 rounded-full transition-colors duration-200",
              currentStep === null
                ? "animate-pulse bg-primary/line-strong motion-reduce:animate-none"
                : index < currentStep
                  ? "bg-primary"
                  : index === currentStep
                    ? "animate-pulse bg-primary/line-strong motion-reduce:animate-none"
                    : "bg-muted"
            )}
          />
        ))}
      </div>
    );
  }

  if (percent !== null) {
    return (
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
        className={cn(
          "h-1.5 w-full overflow-hidden rounded-full bg-muted",
          className
        )}
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
    );
  }

  return (
    <div
      role="progressbar"
      aria-label={label}
      className={cn(
        "relative h-1.5 w-full overflow-hidden rounded-full bg-muted",
        className
      )}
    >
      {reduced ? (
        <div className="h-full w-1/2 rounded-full bg-primary/line-strong" />
      ) : (
        <motion.div
          className="h-full w-2/5 rounded-full bg-primary/line-strong"
          initial={{ x: "-100%" }}
          animate={{ x: "250%" }}
          transition={{
            duration: 1.4,
            repeat: Infinity,
            ease: ACTION_EASE,
          }}
        />
      )}
    </div>
  );
}

/**
 * Standard single-action failure button for inline rows and cards.
 */
export function ActionFeedbackRetry({
  state,
  size = "sm",
  variant = "secondary",
  disabled = false,
  testId,
}: {
  state: ActionFeedbackState;
  size?: "xs" | "sm";
  variant?: "primary" | "secondary" | "ghost";
  disabled?: boolean;
  testId?: string;
}): JSX.Element | null {
  if (state.phase !== "failed" || !state.onRetry) return null;
  return (
    <Button
      type="button"
      size={size}
      variant={variant}
      disabled={disabled}
      onClick={state.onRetry}
      data-testid={testId}
    >
      {state.retryLabel ?? "Try again"}
    </Button>
  );
}
