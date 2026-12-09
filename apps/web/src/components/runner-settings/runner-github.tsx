import { runnerError } from "@/lib/runner-error";
import {
  githubCliMissing,
  githubDeviceUrl,
  isGitHubAccountIssue,
  type GitHubStatus,
} from "@dispatch/shared";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Github, Loader2, TriangleAlert } from "lucide-react";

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
    // Device-code transitions are runner-local until a terminal account snapshot.
    refetchInterval: (query) =>
      query.state.data?.status === "pending" ? 2_000 : false,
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
    onSuccess: async (value) => {
      client.setQueryData(key, value);
      client.removeQueries({
        queryKey: ["runner-repository-search", runner.id],
      });
      await client.invalidateQueries({ queryKey: key });
    },
    onError: () => client.invalidateQueries({ queryKey: key }),
  });
  const state = (live ? account.data : undefined) ?? runner.lastKnown?.github;
  const signedIn = state?.status === "signed-in" ? state : null;
  const pending = state?.status === "pending" ? state : null;
  const missingCli =
    state?.status === "unavailable" && state.message === githubCliMissing;
  const busy = (op: "login" | "logout" | "cancel") =>
    action.isPending && action.variables === op;

  let title: string;
  let meta: string | undefined;
  let metaTone: "neutral" | "warning" | "danger" = "neutral";
  let trailing: React.ReactNode = null;
  if (!state && account.isPending) {
    title = "GitHub";
    meta = "Checking the account…";
  } else if (missingCli) {
    title = "GitHub CLI not installed";
    // A failed check keeps the last state; say the check itself failed.
    const checkFailed = live && account.isError && !account.isFetching;
    meta = checkFailed
      ? "Couldn’t check the account. Try again."
      : `Install GitHub CLI on ${runner.name}, then check again`;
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
          pending={live && account.isFetching}
          disabled={!live}
          onClick={() => void account.refetch()}
        >
          Check again
        </Button>
      </div>
    );
  } else if (live && account.isError && !state) {
    title = "GitHub";
    meta = "Couldn’t read the account";
    metaTone = "danger";
    trailing = (
      <Button
        size="sm"
        variant="secondary"
        pending={account.isFetching}
        onClick={() => void account.refetch()}
      >
        Retry
      </Button>
    );
  } else if (signedIn) {
    title = `@${signedIn.login}`;
    meta = "Signed in";
    trailing = (
      <Button
        size="sm"
        variant="ghost"
        pending={busy("logout")}
        disabled={action.isPending || !live}
        onClick={() => setConfirmLogout(true)}
      >
        Sign out
      </Button>
    );
  } else if (pending) {
    title = "Signing in";
    meta = pending.code ? undefined : "Requesting a device code…";
    trailing = (
      <Button
        size="sm"
        variant="ghost"
        aria-label="Cancel sign-in"
        pending={busy("cancel")}
        disabled={action.isPending}
        onClick={() => action.mutate("cancel")}
      >
        Cancel
      </Button>
    );
  } else {
    title = "Not signed in";
    meta =
      state?.status === "failed"
        ? runnerError(state.message, "Sign-in didn’t complete")
        : state?.status === "unavailable" && isGitHubAccountIssue(state.message)
          ? runnerError(state.message, "GitHub account unavailable")
          : `Agents on ${runner.name} can’t use private repositories or open pull requests`;
    metaTone = state?.status === "failed" ? "danger" : "warning";
    trailing = (
      <Button
        size="sm"
        variant="primary"
        aria-label="Sign in to GitHub"
        pending={busy("login")}
        disabled={action.isPending || !live}
        onClick={() => action.mutate("login")}
      >
        Sign in
      </Button>
    );
  }

  return (
    <>
      <RowList data-testid="runner-github">
        <Row
          icon={icon}
          title={title}
          meta={action.isError ? runnerError(action.error) : meta}
          metaTone={action.isError ? "danger" : metaTone}
          trailing={trailing}
        >
          {pending?.code && (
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
                <p
                  role="status"
                  className="flex items-center gap-2 text-muted-foreground"
                >
                  <Loader2
                    className="size-3.5 animate-spin"
                    aria-hidden="true"
                  />
                  Waiting for approval
                </p>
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
