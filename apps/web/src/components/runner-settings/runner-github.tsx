import { runnerError } from "@/lib/runner-error";
import {
  githubCliMissing,
  githubDeviceUrl,
  isGitHubAccountIssue,
  type GitHubStatus,
} from "@dispatch/shared";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Github, TriangleAlert } from "lucide-react";

import {
  ActionFeedbackBar,
  ActionFeedbackRetry,
  ActionFeedbackStatus,
  useActionFeedback,
  type ActionFeedbackState,
} from "@/components/ui/action-feedback";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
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
            icon={icon}
            title="GitHub"
            meta={
              runner.status === "online"
                ? `Update ${runner.name} to manage its GitHub account here`
                : `Shows here when ${runner.name} is online`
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
    void feedback.run(() => action.mutateAsync("login"), {
      pendingLabel: "Starting GitHub sign-in…",
      retryLabel: "Try again",
    });
  };

  const startCancel = () => {
    void feedback.run(() => action.mutateAsync("cancel"), {
      pendingLabel: "Cancelling sign-in…",
      retryLabel: "Try again",
    });
  };

  const startRecheck = () => {
    void feedback.run(
      async () => {
        const result = await account.refetch();
        if (result.error) throw result.error;
        return result.data;
      },
      {
        pendingLabel: "Checking GitHub…",
        retryLabel: "Try again",
      }
    );
  };

  let title: string;
  let meta: React.ReactNode;
  let metaTone: "neutral" | "warning" | "danger" = "neutral";
  let trailing: React.ReactNode = null;

  if (feedback.state.phase === "pending") {
    title = signedIn ? `@${signedIn.login}` : "GitHub";
    meta = <ActionFeedbackStatus state={feedback.state} />;
    trailing = (
      <div className="w-24">
        <ActionFeedbackBar
          state={feedback.state}
          label={feedback.state.label}
        />
      </div>
    );
  } else if (!state && account.isPending) {
    title = "GitHub";
    meta = (
      <ActionFeedbackStatus
        state={{ phase: "progress", label: "Checking GitHub…" }}
      />
    );
  } else if (missingCli) {
    title = "GitHub CLI not installed";
    const checkFailed = live && account.isError && !account.isFetching;
    meta = checkFailed ? (
      <ActionFeedbackStatus
        state={{
          phase: "failed",
          label: "Couldn’t check the account. Try again.",
        }}
      />
    ) : (
      `Install GitHub CLI on ${runner.name}, then check again`
    );
    metaTone = checkFailed ? "danger" : "warning";
    trailing = (
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild size="sm" variant="ghost">
          <a href={githubCliInstallUrl} target="_blank" rel="noreferrer">
            Install guide
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={!live || account.isFetching}
          onClick={startRecheck}
        >
          Check again
        </Button>
      </div>
    );
  } else if (live && account.isError && !state) {
    title = "GitHub";
    meta = (
      <ActionFeedbackStatus
        state={{ phase: "failed", label: "Couldn’t read the account" }}
      />
    );
    metaTone = "danger";
    trailing = (
      <Button
        size="sm"
        variant="secondary"
        disabled={account.isFetching}
        onClick={startRecheck}
      >
        Try again
      </Button>
    );
  } else if (signedIn) {
    title = `@${signedIn.login}`;
    meta = (
      <ActionFeedbackStatus state={{ phase: "done", label: "Signed in" }} />
    );
    trailing = (
      <Button
        size="sm"
        variant="ghost"
        disabled={action.isPending || !live}
        onClick={() => setConfirmLogout(true)}
      >
        Sign out
      </Button>
    );
  } else if (pending) {
    title = "Signing in";
    meta = pending.code ? undefined : (
      <ActionFeedbackStatus
        state={{ phase: "progress", label: "Requesting a device code…" }}
      />
    );
    trailing = (
      <Button
        size="sm"
        variant="ghost"
        aria-label="Cancel sign-in"
        disabled={action.isPending}
        onClick={startCancel}
      >
        Cancel
      </Button>
    );
  } else if (feedback.state.phase === "failed") {
    title = "Not signed in";
    meta = <ActionFeedbackStatus state={feedback.state} />;
    metaTone = "danger";
    trailing = (
      <ActionFeedbackRetry
        state={feedback.state}
        variant="primary"
        disabled={!live}
      />
    );
  } else {
    title = "Not signed in";
    meta =
      state?.status === "failed" ? (
        <ActionFeedbackStatus
          state={{
            phase: "failed",
            label: runnerError(state.message, "Sign-in didn’t complete"),
          }}
        />
      ) : state?.status === "unavailable" &&
        isGitHubAccountIssue(state.message) ? (
        runnerError(state.message, "GitHub account unavailable")
      ) : (
        `Agents on ${runner.name} can’t use private repositories or open pull requests`
      );
    metaTone = state?.status === "failed" ? "danger" : "warning";
    trailing = (
      <Button
        size="sm"
        variant="primary"
        aria-label="Sign in to GitHub"
        disabled={action.isPending || !live}
        onClick={startLogin}
      >
        {state?.status === "failed" ? "Try again" : "Sign in"}
      </Button>
    );
  }

  return (
    <>
      <RowList data-testid="runner-github">
        <Row
          icon={icon}
          title={title}
          meta={meta}
          metaTone={metaTone}
          trailing={trailing}
        >
          {pending?.code && feedback.state.phase !== "pending" && (
            <ol className="space-y-3 text-body-sm">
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
                <p>
                  2. Enter this code. Agents on {runner.name} use the account
                  you approve.
                </p>
                <CommandBlock
                  text={pending.code}
                  label="Copy GitHub device code"
                  textClassName="text-body-lg leading-7 tracking-widest"
                />
                <ActionFeedbackStatus
                  state={{
                    phase: "progress",
                    label: "Waiting for approval…",
                  }}
                />
              </li>
            </ol>
          )}
        </Row>
        {signedIn?.gitIdentityUnavailable && (
          <Row
            icon={
              <span className="inline-flex size-9 shrink-0 items-center justify-center">
                <TriangleAlert
                  className="size-4 text-warning-ink"
                  aria-hidden="true"
                />
              </span>
            }
            title="Git identity not set"
            meta={`Set user.name and user.email in the Git config of the account agents run as on ${runner.name}`}
          />
        )}
      </RowList>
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
