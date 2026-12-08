import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Plus } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { CommandBlock } from "@/components/ui/command-block";
import {
  Dialog,
  DialogClose,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import {
  useRunners,
  runnerInstallerQueryKey,
  runnersQueryKey,
} from "@/hooks/use-runners";

export function RunnerCommand({
  value,
  label,
}: {
  value: string;
  label: string;
}) {
  const name = label.toLowerCase();
  return (
    <CommandBlock
      text={value}
      label={`Copy ${name} command`}
      copiedLabel={`Copied ${name} command`}
      testId={`runner-${name.replace(/\s+/g, "-")}-command`}
    />
  );
}

type PairRequest = { id: string; createdAt: string; expiresAt: string };

export function RunnerApprovalForm({
  request,
  onApproved,
  onDenied,
  focusName = false,
}: {
  request: PairRequest;
  focusName?: boolean;
  onApproved?: (runner: { id: string; name: string }) => void;
  onDenied?: () => void;
}) {
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusName) nameInput.current?.focus();
  }, [focusName]);
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const approve = useMutation({
    mutationFn: () =>
      api<{ id: string; name: string }>(
        "/api/v1/runners/connect/" +
          encodeURIComponent(request.id) +
          "/approve",
        {
          method: "POST",
          body: JSON.stringify({ name: name.trim(), code: code.trim() }),
        }
      ),
    onSuccess: async (runner) => {
      onApproved?.(runner);
      setCode("");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: runnersQueryKey }),
        queryClient.invalidateQueries({
          queryKey: ["runner-pairing-requests"],
        }),
      ]);
    },
  });
  const dismiss = useMutation({
    mutationFn: () =>
      api("/api/v1/runners/connect/" + encodeURIComponent(request.id), {
        method: "DELETE",
      }),
    onSuccess: () => {
      onDenied?.();
      void queryClient.invalidateQueries({
        queryKey: ["runner-pairing-requests"],
      });
    },
  });
  return (
    <form
      className="min-h-0 space-y-3 overflow-y-auto p-0.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (
          name.trim() &&
          code.trim() &&
          !approve.isPending &&
          !dismiss.isPending
        ) {
          approve.mutate();
        }
      }}
      data-testid="runner-approval"
    >
      <div className="grid gap-3">
        <label className="space-y-1 text-body-md">
          Runner name
          <Input
            ref={nameInput}
            value={name}
            placeholder="e.g. Build machine"
            maxLength={64}
            required
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="space-y-1 text-body-md">
          Pairing code
          <span className="block text-body-sm text-muted-foreground">
            Enter the code shown in the terminal
          </span>
          <Input
            aria-label="Pairing code"
            value={code}
            required
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
      </div>
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <Button
          type="button"
          variant="ghost"
          disabled={approve.isPending || dismiss.isPending}
          onClick={() => dismiss.mutate()}
        >
          {dismiss.isPending ? "Denying…" : "Deny request"}
        </Button>
        <Button
          type="submit"
          variant="primary"
          disabled={
            !name.trim() ||
            !code.trim() ||
            approve.isPending ||
            dismiss.isPending
          }
        >
          {approve.isPending ? "Approving…" : "Approve runner"}
        </Button>
      </div>
      <div className="min-h-12" aria-live="polite">
        {(approve.error || dismiss.error) && (
          <p className="text-body-md text-danger" role="alert">
            {(approve.error ?? dismiss.error)?.message}
          </p>
        )}
      </div>
    </form>
  );
}

function RunnerPairingRequest({ request }: { request: PairRequest }) {
  const reference = request.id.slice(-8);
  return (
    <li
      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
      data-testid={`runner-approval-request-${request.id}`}
    >
      <span className="text-body-md font-medium">Request {reference}</span>
      <Dialog>
        <DialogTrigger asChild>
          <Button
            size="sm"
            aria-label={`Review request ${reference}`}
            data-testid={`runner-approval-review-${request.id}`}
          >
            Review
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Review request {reference}</DialogTitle>
            <DialogDescription>
              Enter the pairing code printed on the runner.
            </DialogDescription>
          </DialogHeader>
          <RunnerApprovalForm request={request} />
        </DialogContent>
      </Dialog>
    </li>
  );
}

/** What stops Dispatch serving runner downloads right now. */
export type RunnerDownloadsBlockedReason =
  | {
      reason: "gh_missing" | "gh_too_old";
      ghVersion: string | null;
      minimum: string;
    }
  | { reason: "verification_failed" };

export type RunnerInstaller = {
  /** The controller's own build; the command installs or updates to it. */
  revision: string | null;
  version: string;
  source: "release" | "dev" | null;
  command: string | null;
  /** Set while Dispatch can't serve verified runner downloads. */
  blocked?: RunnerDownloadsBlockedReason;
};

const GITHUB_CLI_INSTALL_URL = "https://github.com/cli/cli#installation";

/** Why Dispatch won't serve a runner download, with the one thing to do. */
export function RunnerDownloadsBlocked({
  blocked,
}: {
  blocked: RunnerDownloadsBlockedReason;
}) {
  // Clears by itself: the installer query polls while it is blocked.
  if (blocked.reason === "verification_failed")
    return (
      <Alert
        tone="danger"
        title="Couldn’t get a verified download"
        data-testid="runner-downloads-blocked"
      >
        <p>Dispatch serves only verified downloads.</p>
      </Alert>
    );
  const missing = blocked.reason === "gh_missing";
  return (
    <Alert
      tone="warning"
      title="Can’t verify runner downloads"
      data-testid="runner-downloads-blocked"
    >
      <div className="space-y-2">
        <p>
          GitHub CLI on Dispatch ·{" "}
          {missing ? "not installed" : (blocked.ghVersion ?? "too old")} · needs{" "}
          {blocked.minimum}+
        </p>
        <Button asChild size="sm" variant="secondary">
          <a href={GITHUB_CLI_INSTALL_URL} target="_blank" rel="noreferrer">
            {missing ? "Install GitHub CLI" : "Update GitHub CLI"}
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      </div>
    </Alert>
  );
}

export function useRunnerInstaller(enabled: boolean) {
  return useQuery({
    queryKey: runnerInstallerQueryKey,
    queryFn: () => api<RunnerInstaller>("/api/v1/runners/installer"),
    enabled,
    // While blocked, look again soon: the fix happens off-screen (a gh
    // update, a retried download), and the server's check follows it.
    staleTime: (query) => (query.state.data?.blocked ? 0 : 300_000),
    refetchInterval: (query) => (query.state.data?.blocked ? 15_000 : false),
    retry: false,
  });
}

function usePairingRequests(enabled = true) {
  return useQuery({
    enabled,

    queryKey: ["runner-pairing-requests"],
    queryFn: () => api<{ requests: PairRequest[] }>("/api/v1/runners/connect"),
    refetchInterval: 5000,
    retry: false,
  });
}

export function RunnerPairingRequests() {
  const pending = usePairingRequests();
  if (pending.isError && !pending.data) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-body-md text-danger">
          Could not load pairing requests.
        </p>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void pending.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }

  const requests = pending.data?.requests ?? [];
  if (requests.length === 0) return null;
  return (
    <section aria-labelledby="runner-pairing-heading" className="space-y-2">
      <h3 id="runner-pairing-heading" className="text-body-md font-medium">
        Pending approvals
      </h3>
      <ul className="divide-y divide-border rounded-md border border-border">
        {requests.map((request) => (
          <RunnerPairingRequest key={request.id} request={request} />
        ))}
      </ul>
    </section>
  );
}

export function RunnerOnboarding() {
  const [opened, setOpened] = useState(false);
  const pending = usePairingRequests(opened);
  const runners = useRunners({ enabled: opened, poll: opened });
  const [approved, setApproved] = useState<{ id: string; name: string } | null>(
    null
  );
  const status = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (approved) status.current?.focus();
  }, [approved]);
  const [notice, setNotice] = useState("");
  const previousRequests = useRef<PairRequest[]>([]);
  const requests = pending.data?.requests ?? [];
  useEffect(() => {
    if (!opened) return;
    const requests = pending.data?.requests ?? [];
    if (
      previousRequests.current.some(
        (request) =>
          !requests.some((current) => current.id === request.id) &&
          Date.parse(request.expiresAt) <= Date.now()
      )
    )
      setNotice("Request expired. Run the connect command again.");
    previousRequests.current = requests;
  }, [opened, pending.data]);
  const online = runners.data?.some(
    (runner) => runner.id === approved?.id && runner.status === "online"
  );
  const instructions = useQuery({
    queryKey: ["runner-connect-instructions"],
    queryFn: () => api<{ command: string }>("/api/v1/runners/connect-command"),
    enabled: opened,
    retry: false,
  });
  const installer = useRunnerInstaller(opened);
  return (
    <Dialog
      open={opened}
      onOpenChange={(open) => {
        setOpened(open);
        if (!open) {
          setApproved(null);
          setNotice("");
          previousRequests.current = [];
        }
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="primary" className="shrink-0 gap-1.5">
          <Plus className="size-4" aria-hidden="true" />
          Add runner
        </Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          document
            .querySelector<HTMLButtonElement>(
              '[aria-hidden="false"] input, [data-testid="runner-connect-command-copy"]'
            )
            ?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Add runner</DialogTitle>
          <DialogDescription>Set up a Linux runner.</DialogDescription>
        </DialogHeader>
        <DialogBody className="relative grid grid-cols-1 p-0.5">
          {approved && (
            <div
              className="col-start-1 row-start-1 min-w-0 space-y-3 outline-none"
              role="status"
              ref={status}
              tabIndex={-1}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-body-md font-medium">
                  {approved.name}
                </span>
                <Badge tone={online ? "success" : "neutral"} dot={online}>
                  {!online && <Spinner />}
                  {online ? "Online" : "Connecting"}
                </Badge>
              </div>
              <p className="text-body-sm text-muted-foreground">
                {online
                  ? "Runner ready."
                  : "Approved. Finishing setup on the runner."}
              </p>
            </div>
          )}
          <section
            className={`col-start-1 row-start-1 min-w-0 space-y-3 ${approved || !requests.length ? "invisible pointer-events-none" : ""} ${requests.length > 1 ? "absolute inset-0 overflow-y-auto" : ""}`}
            aria-hidden={!!approved || !requests.length}
          >
            <h4 className="text-body-md font-medium">
              A runner is waiting to connect
            </h4>
            {(requests.length
              ? requests
              : [{ id: "sizing", createdAt: "", expiresAt: "" }]
            ).map((request, index) => (
              <div key={request.id} className="space-y-2">
                {requests.length > 1 && (
                  <p className="text-body-sm text-muted-foreground">
                    Request {index + 1} ·{" "}
                    {new Date(request.createdAt).toLocaleTimeString()}
                  </p>
                )}
                <RunnerApprovalForm
                  request={request}
                  focusName={!approved && !!requests.length && index === 0}
                  onApproved={setApproved}
                  onDenied={() => setNotice("Request denied.")}
                />
              </div>
            ))}
          </section>
          {requests.length > 1 && (
            <div
              aria-hidden="true"
              className="invisible pointer-events-none col-start-1 row-start-1 min-w-0 space-y-3"
            >
              <h4 className="text-body-md font-medium">
                A runner is waiting to connect
              </h4>
              <RunnerApprovalForm
                request={{ id: "sizing", createdAt: "", expiresAt: "" }}
              />
            </div>
          )}
          <div
            className={`col-start-1 row-start-1 min-w-0 ${approved || requests.length ? "invisible pointer-events-none" : ""}`}
            aria-hidden={!!approved || !!requests.length}
          >
            {notice && (
              <p role="status" className="mb-3 text-body-md">
                {notice}
              </p>
            )}
            <section className="space-y-2 pb-4">
              <h4 className="text-body-md font-medium">1. Install on Linux</h4>
              <p className="text-body-sm text-muted-foreground">
                Requires Linux x86-64 or ARM64, systemd, Git, sudo, and GitHub
                CLI 2.57.0+.
              </p>
              {installer.isError ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void installer.refetch()}
                >
                  Retry installer check
                </Button>
              ) : installer.isPending ? (
                <p role="status" className="text-body-md text-muted-foreground">
                  Preparing command…
                </p>
              ) : installer.data?.blocked ? (
                <RunnerDownloadsBlocked blocked={installer.data.blocked} />
              ) : installer.data?.command ? (
                <RunnerCommand value={installer.data.command} label="Install" />
              ) : (
                <p className="text-body-sm text-muted-foreground">
                  Installer unavailable. Connect an installed runner below.
                </p>
              )}
            </section>
            <section className="space-y-2 pt-4">
              <h4 className="text-body-md font-medium">
                2. Connect to Dispatch
              </h4>
              <p className="text-body-sm text-muted-foreground">
                Run this on the runner. Enter its code here next.
              </p>
              {instructions.data ? (
                <RunnerCommand
                  value={instructions.data.command}
                  label="Connect"
                />
              ) : instructions.isError ? (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => void instructions.refetch()}
                >
                  Retry connection instructions
                </Button>
              ) : (
                <p role="status" className="text-body-md text-muted-foreground">
                  Preparing command…
                </p>
              )}
            </section>
          </div>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" disabled={!!approved && !online}>
              {approved ? "Done" : "Close"}
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
