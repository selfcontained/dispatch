import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Plus } from "lucide-react";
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
      <div className="min-h-5" aria-live="polite">
        {(approve.error || dismiss.error) && (
          <p className="text-body-md text-danger" role="alert">
            {(approve.error ?? dismiss.error)?.message}
          </p>
        )}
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
    // Server events invalidate this query when download readiness changes.
    staleTime: (query) => (query.state.data?.blocked ? 0 : 300_000),

    retry: false,
  });
}

function usePairingRequests(enabled = true) {
  return useQuery({
    enabled,

    queryKey: ["runner-pairing-requests"],
    queryFn: () => api<{ requests: PairRequest[] }>("/api/v1/runners/connect"),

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
  const runners = useRunners({ enabled: opened });
  const [approved, setApproved] = useState<{ id: string; name: string } | null>(
    null
  );
  const [installed, setInstalled] = useState(false);
  const [notice, setNotice] = useState("");
  const [ignored, setIgnored] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const previousRequests = useRef<PairRequest[]>([]);
  const requests = (pending.data?.requests ?? []).filter(
    (request) => !ignored.includes(request.id)
  );
  useEffect(() => {
    if (!opened) return;
    const requests = (pending.data?.requests ?? []).filter(
      (request) => !ignored.includes(request.id)
    );
    if (
      previousRequests.current.some(
        (request) =>
          !requests.some((current) => current.id === request.id) &&
          Date.parse(request.expiresAt) <= Date.now()
      )
    )
      setNotice("Request expired.");
    previousRequests.current = requests;
  }, [opened, pending.data, ignored]);
  const status = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (approved) status.current?.focus();
  }, [approved]);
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
  const current = approved
    ? 4
    : requests.length || notice
      ? 3
      : installed
        ? 2
        : 1;
  const active = requests.find((r) => r.id === selected) ?? requests[0];
  const titles = [
    "Install on Linux",
    "Connect to Dispatch",
    "Approve",
    "Online",
  ];
  return (
    <Dialog
      open={opened}
      onOpenChange={(open) => {
        setOpened(open);
        if (!open) {
          setApproved(null);
          setNotice("");
          setSelected(null);
          setIgnored([]);
          setInstalled(false);
          previousRequests.current = [];
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="primary">
          <Plus aria-hidden="true" />
          Add runner
        </Button>
      </DialogTrigger>
      <DialogContent
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          document
            .querySelector<HTMLElement>(
              '[data-testid="runner-install-command-copy"]'
            )
            ?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Add runner</DialogTitle>
          <DialogDescription>Set up a Linux runner.</DialogDescription>
        </DialogHeader>
        <DialogBody className="relative grid grid-cols-1">
          <div
            aria-hidden="true"
            className="invisible pointer-events-none col-start-1 row-start-1 space-y-4"
          >
            {titles.map((title) => (
              <p key={title} className="text-body-md">
                {"\u00a0"}
              </p>
            ))}
            <RunnerApprovalForm
              request={{ id: "sizing", createdAt: "", expiresAt: "" }}
            />
          </div>
          <ol
            className={
              notice || requests.length > 1
                ? "absolute inset-0 min-w-0 space-y-4 overflow-y-auto"
                : "absolute inset-0 flex min-w-0 flex-col gap-4"
            }
            aria-label="Runner setup"
          >
            {titles.map((title, index) => {
              const step = index + 1;
              const complete = step < current || (step === 4 && online);
              return (
                <li
                  key={title}
                  className={
                    step === 3 &&
                    current === 3 &&
                    !notice &&
                    requests.length <= 1
                      ? "flex min-h-0 min-w-0 flex-1 flex-col"
                      : "min-w-0"
                  }
                >
                  <div
                    className={`flex items-center gap-2 text-body-md ${step > current ? "text-muted-foreground" : "font-medium"}`}
                    aria-current={step === current ? "step" : undefined}
                  >
                    {complete ? (
                      <Check
                        className="size-4 text-success"
                        aria-label="Complete"
                      />
                    ) : (
                      <span className="text-muted-foreground">{step}.</span>
                    )}
                    <span>{title}</span>
                    {step === 3 && requests.length > 1 && (
                      <Badge size="sm">{requests.length} requests</Badge>
                    )}
                    {complete && step === 2 && (
                      <span className="text-body-sm text-muted-foreground">
                        Request received
                      </span>
                    )}
                    {complete && step === 3 && (
                      <span className="truncate text-body-sm text-muted-foreground">
                        {approved?.name}
                      </span>
                    )}
                  </div>
                  {step === current && (
                    <div
                      className={`ml-6 mt-3 min-w-0 space-y-3 motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200 ${step === 3 && !notice && requests.length <= 1 ? "min-h-0 flex-1 overflow-y-auto" : ""}`}
                    >
                      {step === 1 && (
                        <>
                          {installer.data?.command ? (
                            <RunnerCommand
                              value={installer.data.command}
                              label="Install"
                            />
                          ) : (
                            <p className="text-body-sm text-muted-foreground">
                              {installer.isPending
                                ? "Preparing installer…"
                                : "Install command unavailable."}
                            </p>
                          )}
                          <Button onClick={() => setInstalled(true)}>
                            Installed · continue
                          </Button>
                        </>
                      )}
                      {step === 2 && (
                        <>
                          <p className="text-body-sm text-muted-foreground">
                            Run on the runner to request a connection.
                          </p>
                          {instructions.data && (
                            <RunnerCommand
                              value={instructions.data.command}
                              label="Connect"
                            />
                          )}
                          <div
                            role="status"
                            className="flex items-center gap-2 text-body-sm text-muted-foreground"
                          >
                            <Spinner />
                            Waiting for the runner…
                          </div>
                        </>
                      )}
                      {step === 3 && (
                        <>
                          {notice ? (
                            <>
                              <p role="status" className="text-body-sm">
                                {notice}
                              </p>
                              <Button
                                onClick={() => {
                                  setNotice("");
                                  setIgnored(
                                    requests.map((request) => request.id)
                                  );
                                  previousRequests.current = [];
                                  setInstalled(true);
                                }}
                              >
                                Start again
                              </Button>
                            </>
                          ) : (
                            <>
                              <div className="space-y-2">
                                {requests.length > 1 && (
                                  <div className="grid gap-1">
                                    {requests.map((request, index) => (
                                      <Button
                                        key={request.id}
                                        variant={
                                          active?.id === request.id
                                            ? "secondary"
                                            : "ghost"
                                        }
                                        size="sm"
                                        className="w-full justify-start"
                                        aria-expanded={
                                          active?.id === request.id
                                        }
                                        aria-controls={`runner-request-${request.id}`}
                                        onClick={() => setSelected(request.id)}
                                      >
                                        Request {index + 1}
                                      </Button>
                                    ))}
                                  </div>
                                )}
                                {active && (
                                  <div id={`runner-request-${active.id}`}>
                                    <RunnerApprovalForm
                                      key={active.id}
                                      request={active}
                                      focusName
                                      onApproved={setApproved}
                                      onDenied={() =>
                                        setNotice("Request denied.")
                                      }
                                    />
                                  </div>
                                )}
                              </div>
                            </>
                          )}
                        </>
                      )}
                      {step === 4 && (
                        <div
                          role="status"
                          ref={status}
                          tabIndex={-1}
                          className="space-y-2 outline-none"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-body-md">
                              {approved?.name}
                            </span>
                            <Badge
                              tone={online ? "success" : "neutral"}
                              dot={online}
                            >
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
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button>{online ? "Done" : "Close"}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
