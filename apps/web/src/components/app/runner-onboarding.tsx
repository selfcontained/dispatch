import { createPortal } from "react-dom";
import {
  AnimatePresence,
  motion,
  useReducedMotion,
  useIsPresent,
} from "framer-motion";
import { WizardProgress, WizardStage } from "@/components/ui/wizard";
import { CardDescription, CardTitle } from "@/components/ui/card";
import {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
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
  RunnerAddressSelect,
  RunnerAddressSummary,
  inAddressEditor,
  useRunnerAddress,
} from "@/components/app/runner-address";
import {
  useRunners,
  runnerInstallerQueryKey,
  runnersQueryKey,
} from "@/hooks/use-runners";

export function RunnerCommand({
  value,
  label,
  stale = false,
  textClassName,
}: {
  value: string;
  label: string;
  /** For another address than the one now chosen: not to be copied. */
  stale?: boolean;
  textClassName?: string;
}) {
  const name = label.toLowerCase();
  return (
    <div
      className={stale ? "opacity-50" : undefined}
      aria-busy={stale}
      ref={(node) => {
        if (node) node.inert = stale;
      }}
    >
      <CommandBlock
        text={value}
        label={`Copy ${name} command`}
        copiedLabel={`Copied ${name} command`}
        testId={`runner-${name.replace(/\s+/g, "-")}-command`}
        textClassName={textClassName}
      />
    </div>
  );
}

type PairRequest = { id: string; createdAt: string; expiresAt: string };

export function RunnerApprovalForm({
  request,
  onApproved,
  onDenied,
  onLockedOut,
  focusName = false,
  actionsTarget,
  onActionsHeight,
}: {
  request: PairRequest;
  focusName?: boolean;
  actionsTarget?: HTMLElement | null;
  onActionsHeight?: (height: number) => void;
  onApproved?: (runner: { id: string; name: string }) => void;
  onDenied?: () => void;
  onLockedOut?: () => void;
}) {
  const formId = useId();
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
    onError: (error) => {
      if (
        error instanceof Error &&
        error.message.startsWith("Too many incorrect codes")
      )
        onLockedOut?.();
      return queryClient.invalidateQueries({
        queryKey: ["runner-pairing-requests"],
      });
    },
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
    onError: () =>
      queryClient.invalidateQueries({ queryKey: ["runner-pairing-requests"] }),
    onSuccess: () => {
      onDenied?.();
      void queryClient.invalidateQueries({
        queryKey: ["runner-pairing-requests"],
      });
    },
  });
  const actions = (
    <>
      <Button
        type="button"
        aria-label={dismiss.isPending ? "Denying…" : "Deny request"}
        variant="ghost"
        disabled={approve.isPending || dismiss.isPending}
        onClick={() => dismiss.mutate()}
      >
        {dismiss.isPending ? (
          "Denying…"
        ) : actionsTarget !== undefined ? (
          <>
            <span className="sm:hidden">Deny</span>
            <span className="hidden sm:inline">Deny request</span>
          </>
        ) : (
          "Deny request"
        )}
      </Button>
      <Button
        form={formId}
        aria-label={approve.isPending ? "Approving…" : "Approve runner"}
        type="submit"
        variant="primary"
        disabled={
          !name.trim() || !code.trim() || approve.isPending || dismiss.isPending
        }
      >
        {approve.isPending ? (
          "Approving…"
        ) : actionsTarget !== undefined ? (
          <>
            <span className="sm:hidden">Approve</span>
            <span className="hidden sm:inline">Approve runner</span>
          </>
        ) : (
          "Approve runner"
        )}
      </Button>
    </>
  );
  return (
    <form
      id={formId}
      className="min-h-0 space-y-1 p-0.5"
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
      {actionsTarget === undefined ? (
        <div className="flex justify-end gap-2 pt-1">{actions}</div>
      ) : actionsTarget ? (
        createPortal(
          <RunnerWizardActions onHeight={onActionsHeight}>
            {actions}
          </RunnerWizardActions>,
          actionsTarget
        )
      ) : null}
    </form>
  );
}

function RunnerWizardActions({
  children,
  onHeight,
}: {
  children: ReactNode;
  onHeight?: (height: number) => void;
}) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!present && node.contains(document.activeElement))
      node
        .closest<HTMLElement>('[role="dialog"]')
        ?.focus({ preventScroll: true });
    node.inert = !present;
  }, [present]);
  useLayoutEffect(() => {
    if (!present || !ref.current) return;
    const node = ref.current;
    const measure = () => onHeight?.(node.getBoundingClientRect().height);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [present, onHeight]);
  return (
    <motion.div
      ref={ref}
      className="absolute inset-x-0 top-1/2 -translate-y-1/2 flex min-w-0 items-center justify-end gap-1"
      initial={{ opacity: 0 }}
      animate={{ opacity: present ? 1 : 0 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduced ? 0.15 : 0.3 }}
      aria-hidden={!present}
      style={{ pointerEvents: present ? undefined : "none" }}
    >
      {children}
    </motion.div>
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
  // Server readiness events refresh the installer query.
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

/** Fixed, so an address of another length never moves the dialog. */
const WIZARD_COMMAND_HEIGHT = "h-[5lh] sm:h-[3lh]";

function addressQuery(address: string | undefined) {
  return address ? `?address=${encodeURIComponent(address)}` : "";
}

export function useRunnerInstaller(enabled: boolean, address?: string) {
  return useQuery({
    queryKey: address
      ? [...runnerInstallerQueryKey, address]
      : runnerInstallerQueryKey,
    queryFn: () =>
      api<RunnerInstaller>("/api/v1/runners/installer" + addressQuery(address)),
    enabled,
    // The old command stays in place while the next address is prepared.
    placeholderData: keepPreviousData,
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
  const [handled, setHandled] = useState<string[]>([]);
  const session = useRef(0);
  // Known synchronously: a refetch can render before `handled` updates.
  const settled = useRef(new Set<string>());
  const [selected, setSelected] = useState<string | null>(null);
  const previousRequests = useRef<PairRequest[]>([]);
  const requests = (pending.data?.requests ?? []).filter(
    (request) => !handled.includes(request.id)
  );
  useLayoutEffect(() => {
    if (!opened) return;
    const requests = (pending.data?.requests ?? []).filter(
      (request) => !handled.includes(request.id)
    );
    if (
      !approved &&
      requests.length === 0 &&
      previousRequests.current.some(
        (request) =>
          !handled.includes(request.id) && !settled.current.has(request.id)
      )
    )
      setNotice("Request ended.");
    previousRequests.current = requests;
  }, [opened, pending.data, handled, approved]);
  const online = runners.data?.some(
    (runner) => runner.id === approved?.id && runner.status === "online"
  );
  const address = useRunnerAddress();
  const instructions = useQuery({
    queryKey: ["runner-connect-instructions", address.address ?? ""],
    queryFn: () =>
      api<{ command: string }>(
        "/api/v1/runners/connect-command" + addressQuery(address.address)
      ),
    enabled: !address.pending,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const installer = useRunnerInstaller(!address.pending, address.address);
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
  const retryQuery =
    current === 1 && installer.isError
      ? installer
      : current === 2 && instructions.isError
        ? instructions
        : null;
  const reduced = useReducedMotion();
  const [actionsTarget, setActionsTarget] = useState<HTMLDivElement | null>(
    null
  );
  const [actionsHeight, setActionsHeight] = useState(36);
  const renderedSession = session.current;
  const restart = () => {
    setNotice("");
    previousRequests.current = [];
    setInstalled(true);
  };
  return (
    <Dialog
      open={opened}
      onOpenChange={(open) => {
        session.current += 1;
        setOpened(open);
        if (!open) {
          setApproved(null);
          setNotice("");
          setSelected(null);
          setHandled([]);
          setInstalled(false);
          previousRequests.current = [];
        }
      }}
    >
      <DialogTrigger asChild>
        <Button id="runner-add" variant="primary">
          <Plus aria-hidden="true" />
          Add runner
        </Button>
      </DialogTrigger>
      <DialogContent
        className="focus:outline-none"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => {
          if (inAddressEditor(e.target)) e.preventDefault();
        }}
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
            <div
              className={
                current === 3 && !notice
                  ? "space-y-4 p-0.5"
                  : "space-y-4 p-0.5 pb-4"
              }
            >
              <div className="space-y-1">
                <CardDescription>Step {current} of 4</CardDescription>
                <CardTitle>{titles[current - 1]}</CardTitle>
              </div>
              {current === 1 && (
                <>
                  <RunnerAddressSelect {...address} />
                  {installer.data?.blocked ? (
                    <RunnerDownloadsBlocked blocked={installer.data.blocked} />
                  ) : installer.data?.command ? (
                    <RunnerCommand
                      value={installer.data.command}
                      label="Install"
                      stale={installer.isPlaceholderData}
                      textClassName={WIZARD_COMMAND_HEIGHT}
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
                  {address.address && (
                    <RunnerAddressSummary
                      address={address.address}
                      onChange={() => setInstalled(false)}
                    />
                  )}
                  {instructions.data && (
                    <RunnerCommand
                      value={instructions.data.command}
                      label="Connect"
                      stale={instructions.isPlaceholderData}
                      textClassName={WIZARD_COMMAND_HEIGHT}
                    />
                  )}
                  {instructions.isError ? (
                    <div className="space-y-2">
                      <p role="alert" className="text-body-sm text-danger">
                        Couldn’t load connect command.
                      </p>
                    </div>
                  ) : (
                    <div
                      role="status"
                      className="flex items-center gap-2 text-body-sm text-muted-foreground"
                    >
                      <Spinner />
                      Waiting for the runner…
                    </div>
                  )}
                </>
              )}
              {current === 3 &&
                (notice ? (
                  <div className="space-y-3">
                    <p role="status" className="text-body-sm">
                      {notice}
                    </p>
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
                        key={`${renderedSession}:${active.id}`}
                        request={active}
                        focusName={false}
                        actionsTarget={actionsTarget}
                        onActionsHeight={setActionsHeight}
                        onApproved={(runner) => {
                          if (!opened || session.current !== renderedSession)
                            return;
                          settled.current.add(active.id);
                          setHandled((ids) => [...ids, active.id]);
                          setNotice("");
                          setApproved(runner);
                        }}
                        onLockedOut={() => {
                          if (!opened || session.current !== renderedSession)
                            return;
                          settled.current.add(active.id);
                          setHandled((ids) => [...ids, active.id]);
                          if (requests.length === 1)
                            setNotice("Too many wrong codes.");
                        }}
                        onDenied={() => {
                          if (!opened || session.current !== renderedSession)
                            return;
                          settled.current.add(active.id);
                          setHandled((ids) => [...ids, active.id]);
                          if (requests.length === 1)
                            setNotice("Request denied.");
                        }}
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
        <DialogFooter
          data-testid="runner-wizard-footer"
          className="-mt-4 flex-nowrap justify-between gap-1 pt-0"
        >
          <motion.div
            animate={{ opacity: online ? 0 : 1 }}
            transition={{ duration: reduced ? 0.15 : 0.3 }}
            aria-hidden={!!online}
            style={{ pointerEvents: online ? "none" : undefined }}
          >
            <DialogClose asChild>
              <Button variant="ghost" tabIndex={online ? -1 : undefined}>
                Close
              </Button>
            </DialogClose>
          </motion.div>
          <div
            className="ml-auto min-w-0 flex-1 relative"
            style={{
              height: actionsHeight,
              transition: reduced
                ? "none"
                : "height 300ms cubic-bezier(0.32, 0.72, 0, 1)",
            }}
          >
            <div ref={setActionsTarget} className="absolute inset-0" />
            <AnimatePresence initial={false}>
              {(current !== 3 || notice) && (
                <RunnerWizardActions
                  key={`${stageKey}:${retryQuery ? "retry" : "ready"}`}
                  onHeight={setActionsHeight}
                >
                  {retryQuery ? (
                    <Button
                      variant="primary"
                      onClick={() => void retryQuery.refetch()}
                    >
                      Try again
                    </Button>
                  ) : current === 1 ? (
                    <Button
                      variant="primary"
                      onClick={() => setInstalled(true)}
                    >
                      Installed · continue
                    </Button>
                  ) : notice ? (
                    <Button variant="primary" onClick={restart}>
                      Start again
                    </Button>
                  ) : online ? (
                    <DialogClose asChild>
                      <Button variant="primary">Done</Button>
                    </DialogClose>
                  ) : null}
                </RunnerWizardActions>
              )}
            </AnimatePresence>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
