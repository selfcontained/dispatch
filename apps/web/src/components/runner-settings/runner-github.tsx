import { runnerError } from "@/lib/runner-error";
import {
  githubCliMissing,
  githubDeviceUrl,
  isGitHubAccountIssue,
  type GitHubStatus,
} from "@dispatch/shared";
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Github } from "lucide-react";

import {
  ActionBar,
  ActionButton,
  ActionDetails,
  ActionLine,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Runner } from "@/hooks/use-runners";
import { api } from "@/lib/api";
import { Group, Row, RowList } from "./parts";

const githubCliInstallUrl = "https://github.com/cli/cli#installation";

const icon = (
  <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle">
    <Github className="size-5" aria-hidden="true" />
  </span>
);

export function RunnerGitHub({ runner }: { runner: Runner }): JSX.Element {
  return (
    <Group title="GitHub" id="github">
      {runner.githubManagement || runner.lastKnown?.github ? (
        <ConnectedAccount
          key={runner.id}
          runner={runner}
          live={Boolean(runner.githubManagement)}
        />
      ) : (
        <RowList data-testid="runner-github">
          <Row
            keepTrailingInline
            icon={icon}
            title="GitHub"
            meta={
              <ActionLine
                rest={
                  runner.status === "online"
                    ? `Update ${runner.name} to manage it here`
                    : `Shows here when ${runner.name} is online`
                }
              />
            }
          />
        </RowList>
      )}
    </Group>
  );
}

/** The runner's account: as last reported, updated in place while it's online. */
function ConnectedAccount({ runner, live }: { runner: Runner; live: boolean }) {
  const client = useQueryClient();
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const path = `/api/v1/runners/${encodeURIComponent(runner.id)}/github`;
  const key = ["runner-github-account", runner.id] as const;
  const account = useQuery<GitHubStatus>({
    queryKey: key,
    queryFn: ({ signal }) =>
      api<GitHubStatus>(path, { signal, cache: "no-store" }),
    enabled: live,
    retry: false,
    gcTime: 0,
  });
  const action = useMutation({
    gcTime: 0,
    mutationFn: async (op: "login" | "logout" | "cancel") => {
      const result = await api<GitHubStatus>(
        op === "logout" ? path : `${path}/login`,
        { method: op === "login" ? "POST" : "DELETE" }
      );
      if (result.status === "unavailable" || result.status === "failed")
        throw new Error(
          result.message ?? "Couldn’t complete the GitHub request."
        );
      return result;
    },
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (value) => {
      client.setQueryData(key, value);
      client.removeQueries({
        queryKey: ["runner-repository-search", runner.id],
      });
    },
    onError: () => client.invalidateQueries({ queryKey: key }),
  });

  const state = (live ? account.data : undefined) ?? runner.lastKnown?.github;
  const signedIn = state?.status === "signed-in" ? state : null;
  const pending = state?.status === "pending" ? state : null;
  const missingCli =
    state?.status === "unavailable" && state.message === githubCliMissing;

  const serverFeedback: ActionFeedbackState = pending
    ? {
        phase: "progress",
        label: pending.code
          ? "Waiting for approval…"
          : "Requesting a device code…",
      }
    : { phase: "idle" };

  const feedback = useActionFeedback({
    server: serverFeedback,
    serverVersion: `${state?.status ?? ""}:${pending?.code ?? ""}:${signedIn?.login ?? ""}`,
    formatError: (error) => runnerError(error),
  });

  const startLogin = () => {
    setSigningIn(true);
    void feedback.run(() => action.mutateAsync("login"), {
      pendingLabel: "Starting sign-in…",
    });
  };

  const startCancel = () => {
    setSigningIn(false);
    void feedback.run(() => action.mutateAsync("cancel"), {
      pendingLabel: "Cancelling sign-in…",
    });
  };

  const startRecheck = () => {
    void feedback.run(
      async () => {
        const result = await account.refetch();
        if (result.error) throw result.error;
        return result.data;
      },
      { pendingLabel: "Checking GitHub…" }
    );
  };

  const signedInLogin = signedIn?.login;
  const resetFeedback = feedback.reset;
  useEffect(() => {
    if (!signedInLogin) return;
    setSigningIn(false);
    // An earlier sign-in error no longer applies.
    resetFeedback();
  }, [signedInLogin, resetFeedback]);

  const busy = feedback.state.phase === "pending";
  const failedLocal = feedback.state.phase === "failed";
  const checkFailed = missingCli && live && account.isError && !busy;

  let rest = "Not signed in";
  let tone: "neutral" | "warning" | "danger" = "warning";
  let label: string | null = "Sign in";
  let onClick = startLogin;
  let detailsAction: React.ReactNode = null;

  if (!state && account.isPending) {
    rest = "Checking GitHub…";
    tone = "neutral";
    label = null;
  } else if (missingCli) {
    rest = checkFailed
      ? "Couldn’t check the account. Try again."
      : `Install GitHub CLI on ${runner.name}, then check again`;
    tone = checkFailed ? "danger" : "warning";
    label = "Check again";
    onClick = startRecheck;
    detailsAction = (
      <a
        href={githubCliInstallUrl}
        target="_blank"
        rel="noreferrer"
        className="inline-flex shrink-0 items-center gap-1 text-body-sm text-info hover:underline"
      >
        Install guide
        <ExternalLink className="size-3" aria-hidden="true" />
      </a>
    );
  } else if (live && account.isError && !state) {
    rest = "Couldn’t read the account";
    tone = "danger";
    label = "Try again";
    onClick = startRecheck;
  } else if (signedIn) {
    rest = signedIn.gitIdentityUnavailable
      ? "Git identity not set"
      : "Signed in";
    tone = signedIn.gitIdentityUnavailable ? "warning" : "neutral";
    label = "Sign out";
    onClick = () => setConfirmLogout(true);
    if (signedIn.gitIdentityUnavailable)
      detailsAction = (
        <ActionDetails title="Git identity not set">
          <p className="text-body-md">
            Set user.name and user.email in the Git config of the account agents
            run as on {runner.name}.
          </p>
        </ActionDetails>
      );
  } else if (pending) {
    rest = "Waiting for approval…";
    tone = "neutral";
    label = "Continue";
    onClick = () => setSigningIn(true);
  } else if (state?.status === "failed") {
    rest = `Sign-in failed · ${runnerError(state.message, "Try again")}`;
    tone = "danger";
    label = "Try again";
  } else if (
    state?.status === "unavailable" &&
    isGitHubAccountIssue(state.message)
  ) {
    rest = runnerError(state.message, "GitHub account unavailable");
  }
  // A signed-in row's button signs out; only a failed sign-out retries there.
  if (failedLocal && !(signedIn && action.variables !== "logout"))
    label = "Try again";
  // Waiting on the person reads as the row's own line, unless something failed.
  const awaitingApproval = Boolean(pending?.code) && !busy && !failedLocal;

  return (
    <>
      <RowList data-testid="runner-github">
        <Row
          keepTrailingInline
          icon={icon}
          title={
            signedIn
              ? `@${signedIn.login}`
              : missingCli
                ? "GitHub CLI not installed"
                : "GitHub"
          }
          meta={
            <ActionLine
              state={awaitingApproval ? undefined : feedback.state}
              rest={rest}
              restKey={rest}
              tone={tone}
              action={detailsAction}
              data-testid="runner-github-status"
            />
          }
          trailing={
            <ActionButton
              label={label}
              labels={[
                "Sign in",
                "Sign out",
                "Continue",
                "Try again",
                "Check again",
              ]}
              aria-label={label === "Sign in" ? "Sign in to GitHub" : undefined}
              variant={label === "Sign out" ? "ghost" : "primary"}
              pending={busy}
              disabled={!live || action.isPending || account.isFetching}
              onClick={onClick}
            />
          }
          bar={<ActionBar state={feedback.state} label="GitHub" />}
        />
      </RowList>
      <Dialog open={signingIn} onOpenChange={setSigningIn}>
        <DialogContent size="md" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Sign in to GitHub</DialogTitle>
          </DialogHeader>
          <DialogBody className="min-h-64 space-y-3 text-body-sm">
            <ActionLine
              state={
                awaitingApproval
                  ? { phase: "progress", label: "Waiting for approval…" }
                  : feedback.state
              }
              rest={rest}
              tone={tone}
            />
            {pending?.code && (
              <ol className="space-y-3">
                <li className="space-y-1.5">
                  <p>1. Open GitHub’s device page.</p>
                  <Button asChild size="sm" variant="secondary">
                    <a href={githubDeviceUrl} target="_blank" rel="noreferrer">
                      Open GitHub
                      <ExternalLink aria-hidden="true" />
                    </a>
                  </Button>
                </li>
                <li className="space-y-1.5">
                  <p>2. Enter this code. Agents on {runner.name} use it.</p>
                  <CommandBlock
                    text={pending.code}
                    label="Copy GitHub device code"
                    textClassName="text-body-lg leading-7 tracking-widest"
                  />
                </li>
              </ol>
            )}
            <div className="flex justify-end gap-2">
              {(failedLocal || state?.status === "failed") && !busy && (
                <Button size="sm" variant="primary" onClick={startLogin}>
                  Try again
                </Button>
              )}
              {pending && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Cancel sign-in"
                  disabled={action.isPending}
                  onClick={startCancel}
                >
                  Cancel
                </Button>
              )}
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirmLogout}
        onOpenChange={setConfirmLogout}
        title={`Sign out of GitHub on ${runner.name}?`}
        description={`Agents on ${runner.name} lose access through ${signedIn ? `@${signedIn.login}` : "this account"}. This removes the saved login from the machine; revoke the token on GitHub separately.`}
        confirmLabel="Sign out"
        errorTitle="Couldn’t sign out."
        tone="danger"
        onConfirm={() => action.mutateAsync("logout").then(() => undefined)}
      />
    </>
  );
}
