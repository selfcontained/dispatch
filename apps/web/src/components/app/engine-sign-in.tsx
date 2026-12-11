import type { EngineLoginEngine, EngineScope } from "@dispatch/shared";
import { useEffect, useRef, useState } from "react";

import { Row } from "@/components/runner-settings/parts";
import {
  ActionBar,
  ActionButton,
  ActionLine,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isLoginActive, useEngineLogin } from "@/hooks/use-engine-login";
import { runnerError } from "@/lib/runner-error";

/**
 * The account row of an engine's page, and the sign-in it opens. The server
 * runs the CLI's login and hands back its link, shown as text to copy rather
 * than a link to follow, so the person picks the browser (or device) it opens
 * in. Claude's sign-in page then shows a code that is pasted back here; Codex
 * shows a code to enter there and finishes by itself.
 *
 * The steps are in a dialog, so the row never changes height. Closing it
 * leaves the login running; the login is read from the server, so a reload or
 * a second device finds it where it stands.
 */
export function EngineSignIn({
  engine,
  label,
  scope,
  signedIn,
  detail,
  live,
  autoStart = false,
  onAutoStarted,
}: {
  engine: EngineLoginEngine;
  label: string;
  scope?: EngineScope;
  /** What the runner last reported. */
  signedIn: boolean | null | undefined;
  detail?: string | null;
  /** The runner can be asked right now. */
  live: boolean;
  /** Start the sign-in once on mount, as when a "Sign in" link led here. */
  autoStart?: boolean;
  /** Told once `autoStart` is used, so a remount doesn't start another. */
  onAutoStarted?: () => void;
}): JSX.Element {
  // Offline, nothing is asked: the row shows what the runner last reported.
  const flow = useEngineLogin(engine, scope, live);
  const { login } = flow;
  const [open, setOpen] = useState(autoStart);
  const [code, setCode] = useState("");
  const succeeded = login?.status === "succeeded" && !!login.finishedAt;
  const active = isLoginActive(login);

  const serverFeedback: ActionFeedbackState = succeeded
    ? { phase: "done", label: "Signed in" }
    : login?.status === "verifying"
      ? { phase: "progress", label: "Checking the code…" }
      : login?.status === "starting" ||
          (login?.status === "waiting" && !login.url)
        ? { phase: "progress", label: "Starting sign-in…" }
        : login?.status === "failed" && login.finishedAt
          ? {
              phase: "failed",
              label: `Sign-in failed · ${runnerError(login.error, "Try again")}`,
            }
          : { phase: "idle" };

  const feedback = useActionFeedback({
    server: serverFeedback,
    serverVersion: `${login?.id ?? ""}:${login?.status ?? ""}:${login?.url ?? ""}:${login?.finishedAt ?? ""}`,
    formatError: (error) =>
      `Sign-in failed · ${runnerError(error, "Try again")}`,
  });

  const start = (restart = false) => {
    if (restart) setCode("");
    void feedback.run(() => flow.startAsync(restart), {
      pendingLabel: "Starting sign-in…",
    });
  };
  const submit = () => {
    if (!code.trim() || feedback.isBusy) return;
    void feedback.run(() => flow.submitCodeAsync(code), {
      pendingLabel: "Checking the code…",
    });
  };
  const cancel = () => {
    setOpen(false);
    void feedback.run(() => flow.cancelAsync(), {
      pendingLabel: "Cancelling sign-in…",
    });
  };

  useEffect(() => {
    if (succeeded) setOpen(false);
  }, [succeeded, login?.id]);

  const autoStarted = useRef(false);
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    if (!autoStart || autoStarted.current || !flow.loaded) return;
    autoStarted.current = true;
    onAutoStarted?.();
    if (!isLoginActive(login)) startRef.current(false);
  }, [autoStart, flow.loaded, login, onAutoStarted]);

  // A sign-in that arrives with the link, before its state has loaded.
  const arriving = autoStart && !flow.loaded;
  const loadError =
    flow.error && !active && !feedback.isBusy
      ? `Sign-in failed · ${runnerError(flow.error, "Try again")}`
      : null;
  const state: ActionFeedbackState = arriving
    ? { phase: "pending", label: "Starting sign-in…" }
    : loadError && feedback.state.phase !== "failed"
      ? { phase: "failed", label: loadError }
      : feedback.state;
  const busy = state.phase === "pending" || state.phase === "progress";
  const waiting = login?.status === "waiting" && !!login.url && !busy;
  const failed = state.phase === "failed" && !active;

  const reported = signedIn === true || succeeded;
  const rest = waiting
    ? "Waiting for you…"
    : reported
      ? "Signed in"
      : signedIn === false
        ? "Signed out"
        : "Sign-in status unknown";
  const buttonLabel = waiting
    ? "Continue"
    : failed
      ? "Try again"
      : reported
        ? null
        : "Sign in";

  return (
    <>
      <Row
        keepTrailingInline
        title={reported && detail ? detail : "Account"}
        meta={
          <ActionLine
            state={waiting ? undefined : state}
            rest={rest}
            restKey={rest}
            tone={reported ? "neutral" : "warning"}
            data-testid="engine-sign-in-status"
          />
        }
        trailing={
          <ActionButton
            label={buttonLabel}
            labels={["Sign in", "Continue", "Try again"]}
            variant="primary"
            pending={busy}
            disabled={!live || (!flow.loaded && !arriving)}
            onClick={() => {
              setOpen(true);
              if (!waiting) start(failed);
            }}
            data-testid="engine-sign-in-start"
          />
        }
        bar={<ActionBar state={state} label={`${label} sign-in`} />}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="md" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Sign in to {label}</DialogTitle>
          </DialogHeader>
          <DialogBody
            className="min-h-64 space-y-3"
            data-testid="engine-sign-in-steps"
          >
            <ActionLine
              state={
                waiting
                  ? { phase: "progress", label: "Waiting for you…" }
                  : state
              }
              rest={rest}
              data-testid="engine-sign-in-dialog-status"
            />
            {waiting && login?.url && (
              <>
                <div className="space-y-1.5">
                  <p className="text-body-sm">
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
                    <p className="text-body-sm">
                      2. Sign in, then enter this code.
                    </p>
                    <CommandBlock
                      text={login.userCode}
                      testId="engine-sign-in-user-code"
                      textClassName="text-body-lg leading-7 tracking-widest"
                    />
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <p className="text-body-sm">
                      2. Sign in, then paste the code.
                    </p>
                    <form
                      className="flex gap-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        submit();
                      }}
                    >
                      <Input
                        value={code}
                        onChange={(event) => setCode(event.target.value)}
                        placeholder="Paste code"
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        aria-label="Sign-in code"
                        className="h-8 text-body-sm"
                        data-testid="engine-sign-in-code"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        className="shrink-0"
                        disabled={!code.trim()}
                        data-testid="engine-sign-in-submit"
                      >
                        Sign in
                      </Button>
                    </form>
                  </div>
                )}
              </>
            )}
            <div className="flex justify-end gap-2">
              {failed && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={() => start(true)}
                >
                  Try again
                </Button>
              )}
              {active && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={cancel}
                  data-testid="engine-sign-in-cancel"
                >
                  Cancel
                </Button>
              )}
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
