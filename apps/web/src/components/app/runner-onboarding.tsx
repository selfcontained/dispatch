import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { WizardProgress, WizardStage } from "@/components/ui/wizard";
import { CardDescription, CardTitle } from "@/components/ui/card";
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
  const reducedMotion = useReducedMotion();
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
        <AnimatePresence initial={false}>
          {(approve.error || dismiss.error) && (
            <motion.p
              role="alert"
              className="overflow-hidden text-body-md text-danger"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{
                height: { duration: reducedMotion ? 0 : 0.2 },
                opacity: { duration: 0.15 },
                ease: "easeOut",
              }}
            >
              {(approve.error ?? dismiss.error)?.message}
            </motion.p>
          )}
        </AnimatePresence>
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
  const stageKey = `${current}:${current === 3 ? notice || active?.id || "pending" : current === 4 ? (online ? "online" : "connecting") : ""}`;
  const reduced = useReducedMotion();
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
        className="focus:outline-none"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Add runner</DialogTitle>
          <DialogDescription>Set up a Linux runner.</DialogDescription>
        </DialogHeader>
        <WizardProgress
          labels={["Install", "Connect", "Approve", "Online"]}
          step={current}
          label="Runner setup progress"
          compactOnMobile
        />
        <DialogBody>
          <WizardStage
            step={current}
            stageKey={stageKey}
            focusOnArrival={current === 3 && !notice}
          >
            <div className="space-y-4 p-0.5">
              <div className="space-y-1">
                <CardDescription>Step {current} of 4</CardDescription>
                <CardTitle>{titles[current - 1]}</CardTitle>
              </div>
              {current === 1 && (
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
                </>
              )}
              {current === 2 && (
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
              {current === 3 &&
                (notice ? (
                  <div className="space-y-3">
                    <p role="status" className="text-body-sm">
                      {notice}
                    </p>
                    <Button
                      variant="primary"
                      onClick={() => {
                        setNotice("");
                        setIgnored(requests.map((r) => r.id));
                        previousRequests.current = [];
                        setInstalled(true);
                      }}
                    >
                      Start again
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {requests.length > 1 && (
                      <div className="grid gap-1">
                        {requests.map((request, index) => (
                          <Button
                            key={request.id}
                            size="sm"
                            variant={
                              request.id === active?.id ? "secondary" : "ghost"
                            }
                            className="w-full justify-start"
                            aria-expanded={request.id === active?.id}
                            onClick={() => setSelected(request.id)}
                          >
                            Request {index + 1}
                          </Button>
                        ))}
                      </div>
                    )}
                    {active && (
                      <RunnerApprovalForm
                        key={active.id}
                        request={active}
                        focusName={false}
                        onApproved={setApproved}
                        onDenied={() => setNotice("Request denied.")}
                      />
                    )}
                  </div>
                ))}
              {current === 4 && (
                <div role="status" className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-body-md">{approved?.name}</span>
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
            </div>
          </WizardStage>
        </DialogBody>
        <DialogFooter className={current === 1 ? "justify-between" : undefined}>
          <DialogClose asChild>
            <Button
              variant={online ? "primary" : "ghost"}
              aria-label={online ? "Done" : "Close"}
            >
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={online ? "done" : "close"}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: reduced ? 0 : 0.15 }}
                >
                  {online ? "Done" : "Close"}
                </motion.span>
              </AnimatePresence>
            </Button>
          </DialogClose>
          {current === 1 && (
            <Button variant="primary" onClick={() => setInstalled(true)}>
              Installed · continue
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
