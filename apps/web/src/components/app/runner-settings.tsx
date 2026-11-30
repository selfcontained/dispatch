import { RunnerProviderUsage } from "@/components/runner-engines/runner-provider-usage";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronRight, Ellipsis, Server } from "lucide-react";
import {
  Link,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RunnerEngines } from "@/components/runner-engines/runner-engines";
import { useEnginesRefreshAfterUpdate } from "@/hooks/use-runner-engines";
import {
  runnersQueryKey,
  useRunnerMutations,
  useRunners,
  useWantedBuildRefresh,
  type Runner,
  type RunnerStatus,
} from "@/hooks/use-runners";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { RunnerGitHubAccount } from "./runner-github-account";
import { isRunnerHealthFresh, RunnerHealthDetails } from "./runner-health";
import { RunnerOnboarding, RunnerPairingRequests } from "./runner-onboarding";
import { RunnerUpdateStatus } from "./runner-update";
import { SettingsPage } from "./settings-layout";

const STATUS_LABEL: Record<RunnerStatus, string> = {
  pending: "Waiting to pair",
  online: "Online",
  offline: "Offline",
  revoked: "Revoked",
};

const STATUS_DOT: Record<RunnerStatus, string> = {
  pending: "bg-status-waiting",
  online: "bg-status-working",
  offline: "bg-muted-foreground/veil",
  revoked: "bg-danger",
};

function RunnerStatusLabel({
  runner,
  checkedAt,
}: {
  runner: Runner;
  checkedAt?: number;
}) {
  if (!runner.status) return null;
  const health =
    checkedAt !== undefined && isRunnerHealthFresh(runner, checkedAt)
      ? runner.health
      : undefined;
  return (
    <span className="inline-flex max-w-full items-baseline gap-1.5 whitespace-normal text-body-sm text-muted-foreground">
      <span
        className={cn(
          "size-1.5 shrink-0 self-start rounded-full mt-[5px]",
          STATUS_DOT[runner.status]
        )}
        aria-hidden="true"
      />
      <span>
        <span data-testid={`runner-status-${runner.id}`}>
          {STATUS_LABEL[runner.status]}
        </span>
        {health && (
          <span>
            {" · "}
            {health.working > 0
              ? `${health.working} working`
              : `${health.sessions} ${health.sessions === 1 ? "session" : "sessions"}`}
          </span>
        )}
      </span>
    </span>
  );
}

export function RunnerSettings(): JSX.Element {
  const runners = useRunners({ poll: true });
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [notice, setNotice] = useState("");
  const queryClient = useQueryClient();
  const clearRevoked = useMutation({
    mutationFn: (ids: string[]) =>
      api<{ cleared: number }>("/api/runners/revoked/clear", {
        method: "POST",
        body: JSON.stringify({ ids }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: runnersQueryKey });
      setNotice("Revoked runners cleared.");
      list.current?.focus();
    },
  });
  const heading = useRef<HTMLHeadingElement>(null);
  // The list's own title is the page header; focus returns to the list.
  const list = useRef<HTMLElement>(null);
  const previousRunner = useRef<string | null>(null);
  const selectedId = params.get("runner");
  const inDetail = selectedId !== null;
  const listParams = new URLSearchParams(params);
  listParams.delete("runner");
  const listSearch = listParams.toString();
  const roster = (runners.data ?? []).filter(
    (runner) => runner.status !== "revoked"
  );
  const history = (runners.data ?? []).filter(
    (runner) => runner.status === "revoked"
  );
  const selected = roster.find((runner) => runner.id === selectedId);
  const loading = runners.isPending;
  const loadFailed = runners.isError && !runners.data;
  const checkedAt = Math.max(runners.dataUpdatedAt, runners.errorUpdatedAt);

  useEffect(() => {
    if (selectedId !== null) {
      previousRunner.current = selectedId;
      if (!loading) {
        heading.current?.focus();
        if (location.hash === "#runner-agent-engines")
          document
            .getElementById("runner-agent-engines")
            ?.scrollIntoView({ block: "start" });
      }
    } else if (previousRunner.current !== null) {
      const row = document.getElementById(
        `runner-select-${encodeURIComponent(previousRunner.current)}`
      );
      (row ?? list.current)?.focus();
      previousRunner.current = null;
    }
  }, [selectedId, selected?.id, loading, loadFailed, location.hash]);

  function backToList() {
    if (location.state?.runnerListSearch === listSearch) {
      navigate(-1);
    } else {
      setParams(listParams, { replace: true });
    }
  }

  function onRevoked(runner: Runner) {
    setNotice(`Access revoked for ${runner.name}.`);
    setParams(listParams, { replace: true });
  }

  return (
    <SettingsPage
      page="runners"
      actions={inDetail ? undefined : <RunnerOnboarding />}
    >
      <section
        {...(inDetail
          ? { "aria-labelledby": "runner-settings-heading" }
          : { "aria-label": "Runners", tabIndex: -1, ref: list })}
        data-testid="runner-settings"
        className="min-w-0 space-y-4 focus:outline-none"
      >
        {inDetail && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="-ml-2 gap-1.5"
            onClick={backToList}
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            Back to runners
          </Button>
        )}

        {!inDetail && (
          <>
            <RunnerPairingRequests />
            <p
              role="status"
              className={cn(
                "text-body-md text-muted-foreground",
                !notice && "sr-only"
              )}
            >
              {notice}
            </p>
          </>
        )}

        {inDetail && !selected && (
          <h2
            id="runner-settings-heading"
            tabIndex={-1}
            ref={heading}
            className="text-heading-lg focus:outline-none"
          >
            {loading || loadFailed ? "Runner details" : "Runner unavailable"}
          </h2>
        )}

        {loading ? (
          <p className="text-body-md text-muted-foreground" role="status">
            Loading runners…
          </p>
        ) : loadFailed ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-body-md text-danger" role="alert">
              Could not load runners.
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void runners.refetch()}
            >
              Try again
            </Button>
          </div>
        ) : inDetail ? (
          selected ? (
            <RunnerDetail
              key={selected.id}
              runner={selected}
              heading={heading}
              onRevoked={() => onRevoked(selected)}
            />
          ) : (
            <p className="text-body-md text-muted-foreground">
              This runner is no longer connected.
            </p>
          )
        ) : (
          <>
            {roster.length === 0 ? (
              <p className="text-body-md text-muted-foreground">
                No connected runners.
              </p>
            ) : (
              <ul
                className="divide-y divide-border rounded-md border border-border"
                data-testid="runner-list"
              >
                {roster.map((runner) => {
                  const next = new URLSearchParams(listParams);
                  next.set("runner", runner.id);
                  return (
                    <li
                      key={runner.id}
                      data-testid={`runner-${runner.id}`}
                      data-status={runner.status}
                    >
                      <Link
                        className="flex min-h-12 w-full items-center gap-3 rounded-md px-3 py-2.5 text-body-md font-medium text-foreground transition-colors focus-ring-inset hover:bg-surface-hover"
                        id={`runner-select-${encodeURIComponent(runner.id)}`}
                        data-testid={`runner-select-${runner.id}`}
                        to={{ search: next.toString(), hash: location.hash }}
                        state={{ runnerListSearch: listSearch }}
                        onClick={() => setNotice("")}
                      >
                        <Server
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                          <span className="max-w-full truncate">
                            {runner.name}
                          </span>
                          <RunnerStatusLabel
                            runner={runner}
                            checkedAt={checkedAt}
                          />
                        </span>
                        <ChevronRight
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}

            {history.length > 0 && (
              <details className="text-body-md text-muted-foreground">
                <summary className="w-fit cursor-pointer rounded-sm py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  Revoked runners ({history.length})
                </summary>
                <ul className="mt-1 divide-y divide-border">
                  {history.map((runner) => (
                    <li
                      key={runner.id}
                      className="flex items-center justify-between gap-2 px-3 py-2"
                      data-testid={`runner-${runner.id}`}
                      data-status="revoked"
                    >
                      <span className="min-w-0 break-words">{runner.name}</span>
                      <RunnerStatusLabel runner={runner} />
                    </li>
                  ))}
                </ul>
                <Button
                  type="button"
                  size="sm"
                  className="mt-2"
                  disabled={clearRevoked.isPending}
                  onClick={() => {
                    setNotice("");
                    clearRevoked.mutate(history.map((runner) => runner.id));
                  }}
                >
                  {clearRevoked.isPending
                    ? "Clearing…"
                    : "Clear revoked runners"}
                </Button>
                {clearRevoked.isError && (
                  <p className="mt-2 text-body-md text-danger" role="alert">
                    {clearRevoked.error.message}
                  </p>
                )}
              </details>
            )}
          </>
        )}
      </section>
    </SettingsPage>
  );
}

function RunnerDetail({
  runner,
  heading,
  onRevoked,
}: {
  runner: Runner;
  heading: React.RefObject<HTMLHeadingElement>;
  onRevoked: () => void;
}) {
  const local = runner.kind === "local";
  const engineScope = runner.engineScope ?? {
    kind: "runner" as const,
    runnerId: runner.id,
  };
  useWantedBuildRefresh(runner);
  useEnginesRefreshAfterUpdate(runner.id, Boolean(runner.update?.attempt));
  return (
    <div className="min-w-0 divide-y divide-border" data-testid="runner-detail">
      <header className="flex items-start justify-between gap-2 pb-4">
        <div className="min-w-0">
          <h2
            id="runner-settings-heading"
            tabIndex={-1}
            ref={heading}
            className="break-words text-heading-lg focus:outline-none"
          >
            {runner.name}
          </h2>
          <RunnerStatusLabel runner={runner} />
        </div>
        {!local && (
          <RunnerConnectionActions runner={runner} onRevoked={onRevoked} />
        )}
      </header>

      <div className="py-4">
        <RunnerGitHubAccount runner={runner} />
      </div>

      <section id="runner-agent-engines" className="space-y-2 py-4">
        <h3 className="text-body-md font-medium">Agent engines</h3>
        {runner.status === "online" && runner.engineCapabilities && (
          <p className="text-body-sm text-muted-foreground">
            Install and sign in to Claude or Codex here to see its plan limits
            below.
          </p>
        )}
        {runner.status !== "online" ? (
          <p className="text-body-md text-muted-foreground">
            Available when the runner is online.
          </p>
        ) : !runner.engineManagement ? (
          <p className="text-body-md text-muted-foreground">
            Engine management isn’t supported on this runner.
          </p>
        ) : (
          <>
            <RunnerEngines
              scope={engineScope}
              capabilities={runner.engineCapabilities}
              updating={Boolean(runner.update?.attempt)}
            />
            {runner.engineCapabilities ? (
              <RunnerProviderUsage
                key={runner.id}
                runnerId={runner.id}
                scope={engineScope}
                allowReset
              />
            ) : (
              <p className="text-body-sm text-muted-foreground">
                Update this runner to read plan limits and plugins.
              </p>
            )}
          </>
        )}
      </section>

      <div className="space-y-2 py-4">
        <RunnerUpdateStatus runner={runner} />
        <RunnerHealthDetails runner={runner} />
      </div>
    </div>
  );
}

function RunnerConnectionActions({
  runner,
  onRevoked,
}: {
  runner: Runner;
  onRevoked: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { revoke } = useRunnerMutations();

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <IconButton
            label="Runner actions"
            ref={trigger}
            data-testid={`runner-actions-${runner.id}`}
          >
            <Ellipsis aria-hidden="true" />
          </IconButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (confirmOpen) event.preventDefault();
          }}
        >
          <DropdownMenuItem
            data-testid={`runner-revoke-${runner.id}`}
            onSelect={() => {
              revoke.reset();
              setConfirmOpen(true);
            }}
          >
            Revoke connection
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!revoke.isPending) setConfirmOpen(open);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            trigger.current?.focus();
          }}
        >
          <AlertDialogTitle className="break-words text-heading-md">
            Revoke access for {runner.name}?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-body-md text-muted-foreground">
            This disconnects the runner and blocks new sessions on it. To
            reconnect it, pair it again.
          </AlertDialogDescription>
          {revoke.isError && (
            <p className="text-body-md text-danger" role="alert">
              {revoke.error.message}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialogCancel disabled={revoke.isPending}>
              Cancel
            </AlertDialogCancel>
            <Button
              type="button"
              variant="danger"
              disabled={revoke.isPending}
              aria-label={`Confirm revoke ${runner.name}`}
              data-testid={`runner-revoke-confirm-${runner.id}`}
              onClick={() =>
                void revoke.mutateAsync(runner.id).then(onRevoked, () => {
                  // The dialog displays the mutation error.
                })
              }
            >
              {revoke.isPending ? "Revoking…" : "Revoke access"}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
