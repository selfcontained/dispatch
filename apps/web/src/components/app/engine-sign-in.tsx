import { runnerError } from "@/lib/runner-error";
import type { EngineScope } from "@dispatch/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";

import type { EngineLogin, EngineLoginEngine } from "@dispatch/shared";

import {
  ActionFeedbackBar,
  ActionFeedbackStatus,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import { Input } from "@/components/ui/input";
import { isLoginActive, useEngineLogin } from "@/hooks/use-engine-login";

/**
 * Sign an engine's CLI in on the server, in place. The server runs the
 * CLI's login and hands back its link, shown as text to copy rather than a
 * link to follow, so the person picks the browser (or device) it opens in.
 * Claude's sign-in page then shows a code that is pasted back here; Codex
 * shows a code to enter there and finishes by itself.
 *
 * Inline rather than a dialog, and read from the server rather than held
 * here: a reload, a second device or the row scrolling away and back all
 * find the login where it stands.
 */
export function EngineSignIn({
  engine,
  scope,
  since,
  onSignedIn,
  extra,
  primary = false,
  autoStart = false,
  onAutoStarted,
}: {
  engine: EngineLoginEngine;
  scope?: EngineScope;
  /**
   * Only a login that ended after this shows how it ended (and fires
   * `onSignedIn`); an older one leaves the Sign in button. ISO time.
   * Absent, the latest login the server still has shows how it ended,
   * so a page that reloaded mid-sign-in still says it worked.
   */
  since?: string;
  /** Called once per login that succeeded after `since`. */
  onSignedIn?: (login: EngineLogin) => void;
  /** Shown beside Sign in while nothing is under way. */
  extra?: ReactNode;
  /** Sign in is the one primary action, as in a failed turn's Alert. */
  primary?: boolean;
  /** Start the sign-in once on mount, as when a "Sign in" link led here. */
  autoStart?: boolean;
  /** Told once `autoStart` is used, so a remount doesn't start another. */
  onAutoStarted?: () => void;
}): JSX.Element {
  const flow = useEngineLogin(engine, scope);
  const { login } = flow;
  const [code, setCode] = useState("");
  const recent =
    !!login?.finishedAt && (since === undefined || login.finishedAt > since);

  const signedIn = login?.status === "succeeded" && recent ? login : null;
  const fired = useRef<string | null>(null);
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;
  useEffect(() => {
    if (!signedIn || fired.current === signedIn.id) return;
    fired.current = signedIn.id;
    onSignedInRef.current?.(signedIn);
  }, [signedIn]);

  const serverFeedback: ActionFeedbackState = signedIn
    ? {
        phase: "done",
        label: `Signed in${signedIn.detail ? ` (${signedIn.detail})` : ""}`,
      }
    : login?.status === "verifying"
      ? { phase: "progress", label: "Checking the code…" }
      : login?.status === "starting" ||
          (login?.status === "waiting" && !login.url)
        ? { phase: "progress", label: "Starting sign-in…" }
        : login?.status === "failed" && recent
          ? {
              phase: "failed",
              label: runnerError(login.error, "Sign-in failed"),
            }
          : { phase: "idle" };

  const feedback = useActionFeedback({
    server: serverFeedback,
    serverVersion: `${login?.id ?? ""}:${login?.status ?? ""}:${login?.url ?? ""}:${login?.finishedAt ?? ""}`,
    formatError: (error) => runnerError(error, "Sign-in failed"),
  });

  const startLogin = (restart = false) => {
    if (restart) setCode("");
    void feedback.run(() => flow.startAsync(restart), {
      pendingLabel: "Starting sign-in…",
      retryLabel: "Try again",
    });
  };

  const submitCode = (value: string) => {
    void feedback.run(() => flow.submitCodeAsync(value), {
      pendingLabel: "Checking the code…",
      retryLabel: "Try again",
    });
  };

  const cancelLogin = () => {
    void feedback.run(() => flow.cancelAsync(), {
      pendingLabel: "Cancelling sign-in…",
    });
  };

  const autoStarted = useRef(false);
  const startLoginRef = useRef(startLogin);
  startLoginRef.current = startLogin;
  useEffect(() => {
    if (!autoStart || autoStarted.current || !flow.loaded) return;
    autoStarted.current = true;
    onAutoStarted?.();
    if (!isLoginActive(login)) startLoginRef.current(false);
  }, [autoStart, flow.loaded, login, onAutoStarted]);

  const lead = primary
    ? ({ size: "sm", variant: "primary" } as const)
    : ({ size: "xs", variant: "secondary" } as const);

  if (signedIn) {
    return (
      <ActionFeedbackStatus
        state={{
          phase: "done",
          label: `Signed in${signedIn.detail ? ` (${signedIn.detail})` : ""}.`,
        }}
        data-testid="engine-sign-in-done"
      />
    );
  }

  // Arriving from a row "Sign in" button: immediately show progress instead of
  // a dead disabled "Sign in" button while `login_status` resolves.
  if (autoStart && !flow.loaded && !autoStarted.current) {
    const startingState: ActionFeedbackState = {
      phase: "pending",
      label: "Starting sign-in…",
    };
    return (
      <div className="space-y-2">
        <ActionFeedbackStatus state={startingState} />
        <ActionFeedbackBar state={startingState} label="Starting sign-in" />
      </div>
    );
  }

  const failed =
    (login?.status === "failed" && recent && !feedback.isBusy) ||
    (feedback.state.phase === "failed" && !isLoginActive(login)) ||
    (flow.error && !isLoginActive(login) && !feedback.isBusy);

  if (failed) {
    const message =
      feedback.state.phase === "failed"
        ? feedback.state.label
        : runnerError(flow.error ?? login?.error, "Sign-in failed");
    return (
      <div className="space-y-2" data-testid="engine-sign-in-failed">
        <ActionFeedbackStatus state={{ phase: "failed", label: message }} />
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size={primary ? "sm" : "xs"}
            variant="primary"
            onClick={() => startLogin(true)}
            disabled={feedback.isBusy || flow.starting}
          >
            Try again
          </Button>
          {extra}
        </div>
      </div>
    );
  }

  const cancelling =
    flow.cancelling ||
    (feedback.state.phase === "pending" &&
      feedback.state.label === "Cancelling sign-in…");

  const cancel = (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      disabled={cancelling || flow.submitting}
      onClick={cancelLogin}
      data-testid="engine-sign-in-cancel"
    >
      Cancel
    </Button>
  );

  if (!isLoginActive(login)) {
    if (feedback.isBusy || flow.starting) {
      const pendingState: ActionFeedbackState =
        feedback.state.phase === "pending" ||
        feedback.state.phase === "progress"
          ? feedback.state
          : { phase: "pending", label: "Starting sign-in…" };
      return (
        <div className="space-y-2" data-testid="engine-sign-in-pending">
          <ActionFeedbackStatus state={pendingState} />
          <ActionFeedbackBar state={pendingState} label={pendingState.label} />
        </div>
      );
    }
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          {...lead}
          disabled={!flow.loaded}
          onClick={() => startLogin(false)}
          data-testid="engine-sign-in-start"
        >
          Sign in
        </Button>
        {extra}
      </div>
    );
  }

  if (login?.status !== "waiting" || !login.url) {
    const activeState: ActionFeedbackState = feedback.isBusy
      ? feedback.state
      : {
          phase: "progress",
          label:
            login?.status === "verifying"
              ? "Checking the code…"
              : "Starting sign-in…",
        };
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ActionFeedbackStatus state={activeState} />
          {cancel}
        </div>
        <ActionFeedbackBar
          state={activeState}
          label={
            activeState.phase === "pending" || activeState.phase === "progress"
              ? activeState.label
              : "Signing in"
          }
        />
      </div>
    );
  }

  const submitting =
    flow.submitting ||
    (feedback.state.phase === "pending" &&
      feedback.state.label === "Checking the code…");

  return (
    <div className="min-w-0 space-y-3" data-testid="engine-sign-in-steps">
      <div className="space-y-1.5">
        <p className="text-body-sm text-foreground">
          1. Copy this link and open it in a browser.
        </p>
        <CommandBlock
          text={login.url}
          testId="engine-sign-in-url"
          textClassName="break-all"
        />
      </div>
      {login.userCode ? (
        <div className="space-y-1.5">
          <p className="text-body-sm text-foreground">
            2. Sign in, then enter this code when asked.
          </p>
          <CommandBlock
            text={login.userCode}
            testId="engine-sign-in-user-code"
            textClassName="text-body-lg leading-7 tracking-widest"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ActionFeedbackStatus
              state={
                cancelling
                  ? { phase: "pending", label: "Cancelling sign-in…" }
                  : {
                      phase: "progress",
                      label: "Waiting for you to finish in the browser…",
                    }
              }
            />
            {cancel}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-body-sm text-foreground">
            2. Sign in, then paste the code the page shows.
          </p>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (code.trim() && !submitting && !cancelling) {
                submitCode(code);
              }
            }}
          >
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="Paste code"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              disabled={submitting || cancelling}
              aria-label="Sign-in code"
              className="h-8 text-body-sm"
              data-testid="engine-sign-in-code"
            />
            <Button
              type="submit"
              size="sm"
              className="shrink-0 text-body-sm"
              disabled={!code.trim() || submitting || cancelling}
              data-testid="engine-sign-in-submit"
            >
              Sign in
            </Button>
          </form>
          {(submitting || cancelling || feedback.state.phase === "failed") && (
            <div className="space-y-1.5">
              <ActionFeedbackStatus
                state={
                  submitting
                    ? { phase: "progress", label: "Checking the code…" }
                    : cancelling
                      ? { phase: "pending", label: "Cancelling sign-in…" }
                      : feedback.state
                }
              />
              {(submitting || cancelling) && (
                <ActionFeedbackBar
                  state={{
                    phase: "progress",
                    label: submitting
                      ? "Checking the code…"
                      : "Cancelling sign-in…",
                  }}
                  label={
                    submitting ? "Checking the code" : "Cancelling sign-in"
                  }
                />
              )}
            </div>
          )}
          <div className="flex justify-end">{cancel}</div>
        </div>
      )}
    </div>
  );
}
