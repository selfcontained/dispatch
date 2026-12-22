import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Camera,
  CircleSlash,
  CloudOff,
  ExternalLink,
  KeyRound,
  MessageCircle,
  MonitorOff,
  Pencil,
  RotateCw,
  Send,
  ServerCrash,
  ShieldAlert,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  isPreviewId,
  previewOpenUrl,
  type PreviewMetadata,
  type PreviewSessionResponse,
  type PreviewUnavailableStatus,
} from "@dispatch/shared";
import { redactUrl } from "@dispatch/browser-extension/src/lib/element-context";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { IconButton } from "@/components/ui/icon-button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { RowButton } from "@/components/ui/row-button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { usePreview, usePreviewSession } from "@/hooks/use-previews";
import { seatClasses } from "@/lib/agent-seat";
import { cn } from "@/lib/utils";
import {
  PREVIEW_SCREENSHOT_LIMIT,
  useSendFeedback,
  type FeedbackSource,
  type PreviewNote,
} from "./feedback";
import { PreviewToolbar } from "./preview-toolbar";
import { openPreviewWindow } from "./window";
import { PreviewMarkup } from "./markup";
import {
  isMixedContentUrl,
  previewLocation,
  previewUrl,
  type PreviewTarget,
} from "./target";

export const PREVIEW_LOAD_TIMEOUT_MS = 10_000;

type PaneStatus = "waking" | "ready" | "error" | PreviewUnavailableStatus;

type Failure = {
  title: string;
  icon: LucideIcon;
  retry: boolean;
  /** Offer `openUrl` (when the preview is still open and the proxy works). */
  open: boolean;
};

const FAILURES = {
  mixedContent: {
    title: "Preview requires HTTPS",
    icon: MonitorOff,
    retry: false,
    open: true,
  },
  frame: {
    title: "Couldn’t load preview",
    icon: MonitorOff,
    retry: true,
    open: true,
  },
} satisfies Record<string, Failure>;

const UNAVAILABLE: Record<Exclude<PaneStatus, "waking" | "ready">, Failure> = {
  closed: {
    title: "Preview closed",
    icon: CircleSlash,
    retry: false,
    open: false,
  },
  runner_offline: {
    title: "Runner offline",
    icon: CloudOff,
    retry: true,
    open: false,
  },
  runner_upgrade_required: {
    title: "Runner needs an update",
    icon: CloudOff,
    retry: false,
    open: false,
  },
  proxy_unavailable: {
    title: "Previews unavailable",
    icon: ShieldAlert,
    retry: true,
    open: false,
  },
  unreachable: {
    title: "Dev server not reachable",
    icon: ServerCrash,
    retry: true,
    open: true,
  },
  blocked: {
    title: "Preview blocked",
    icon: ShieldAlert,
    retry: true,
    open: true,
  },
  error: {
    title: "Couldn’t open preview",
    icon: MonitorOff,
    retry: true,
    open: true,
  },
};

const REASONS: Record<string, Pick<Failure, "title" | "icon">> = {
  password_required: {
    title: "Set a password to use previews",
    icon: KeyRound,
  },
  external_tls: {
    title: "Previews need Dispatch’s own HTTPS",
    icon: ShieldAlert,
  },
  proxy_disabled: { title: "Previews are turned off", icon: ShieldAlert },
  agent_moved: { title: "Agent moved to another runner", icon: CloudOff },
};

function unavailableFailure(
  status: Exclude<PaneStatus, "waking" | "ready">,
  data: PreviewSessionResponse | undefined
): Failure {
  const base = UNAVAILABLE[status];
  const reason =
    data && data.status !== "ready" && data.reason
      ? REASONS[data.reason]
      : undefined;
  return reason ? { ...base, ...reason } : base;
}

function paneStatus(
  previewId: string,
  live: PreviewMetadata | null | undefined,
  session: {
    data?: PreviewSessionResponse;
    isError: boolean;
    isFetching: boolean;
  }
): PaneStatus {
  // Unknown or pruned ids read back as null: there is nothing left to show.
  if (!isPreviewId(previewId) || live === null || live?.status === "closed")
    return "closed";
  if (session.data?.status === "closed") return "closed";
  if (session.isFetching) return "waking";
  if (session.isError) return "error";
  return session.data?.status ?? "waking";
}

function Screenshot({
  image,
  number,
  onRemove,
}: {
  image: Blob;
  number: number;
  onRemove: () => void;
}) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const src = URL.createObjectURL(image);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [image]);
  if (!url) return null;
  return (
    <div className="flex items-center gap-2 rounded-md border bg-background p-1">
      <Dialog>
        <DialogTrigger
          type="button"
          className="min-w-0 flex-1 cursor-zoom-in rounded-sm focus-ring"
          aria-label="Enlarge screenshot"
        >
          <img
            className="mx-auto max-h-20 rounded-sm object-contain"
            src={url}
            alt={`Screenshot for note ${number}`}
          />
        </DialogTrigger>
        <DialogContent size="lg" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Screenshot for note {number}</DialogTitle>
          </DialogHeader>
          <img
            className="min-h-0 object-contain"
            alt="Enlarged screenshot"
            src={url}
          />
        </DialogContent>
      </Dialog>
      <IconButton label="Remove screenshot" size="icon-sm" onClick={onRemove}>
        <X />
      </IconButton>
    </div>
  );
}

function NoteEditor({
  draft,
  screenshotLimit,
  preview,
  saved,
  onSave,
  onDelete,
  onCancel,
}: {
  draft: PreviewNote;
  screenshotLimit: boolean;
  preview: FeedbackSource;
  saved: boolean;
  onSave: (note: PreviewNote) => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(draft.note);
  const [screenshot, setScreenshot] = useState(draft.screenshot);
  const element = draft.context?.element;
  const label =
    draft.kind === "area"
      ? "Selected area"
      : element?.accessibleName || element?.text || element?.selector;
  return (
    <form
      aria-label={`Note ${draft.number}`}
      className={cn(
        "surface-overlay pointer-events-auto absolute inset-x-2 mx-auto max-h-[calc(100%-16px)] max-w-sm space-y-2 overflow-auto rounded-xl border p-3 shadow-elev-floating",
        "top-2",
        draft.y < 0.5 && "preview-note-below"
      )}
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim()) onSave({ ...draft, note: text.trim(), screenshot });
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="flex items-center gap-2 text-body-sm">
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-full text-seat-foreground",
            seatClasses(draft.number).chip
          )}
        >
          {draft.number}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">
          {label || "Pinned location"}
        </span>
        {saved && (
          <IconButton
            size="icon-sm"
            label="Delete note"
            tone="danger"
            onClick={onDelete}
          >
            <Trash2 />
          </IconButton>
        )}
      </div>
      {screenshot ? (
        <Screenshot
          image={screenshot}
          number={draft.number}
          onRemove={() => setScreenshot(undefined)}
        />
      ) : (
        !saved &&
        !draft.screenshot && (
          <p className="text-label-sm text-muted-foreground">
            {screenshotLimit
              ? "Screenshot limit reached"
              : draft.captureIssue === "blocked"
                ? "Page blocked capture"
                : "Capture failed"}
          </p>
        )
      )}
      <Textarea
        dense
        autoFocus
        value={text}
        aria-label="Note"
        placeholder="Add a note…"
        maxLength={2000}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey))
            event.currentTarget.form?.requestSubmit();
        }}
      />
      <details className="text-label-sm text-muted-foreground">
        <summary className="cursor-pointer rounded-sm focus-ring">
          {element ? "Page and element details" : "Page and position"}
        </summary>
        <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-all">
          {JSON.stringify(
            {
              preview,
              viewport: draft.viewport,
              region: {
                x: draft.x,
                y: draft.y,
                width: draft.width,
                height: draft.height,
              },
              ...draft.context,
            },
            null,
            2
          )}
        </pre>
      </details>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" type="button" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          type="submit"
          disabled={!text.trim()}
        >
          Save note
        </Button>
      </div>
    </form>
  );
}

export function PreviewPane({
  target,
  agentName,
  running,
  onClose,
  viewControl,
  collapsed = false,
  fullScreen = false,
  compactActions = false,
  pageProtocol = window.location.protocol,
  onCollapse,
  onPopOut,
}: {
  target: PreviewTarget;
  agentName: string;
  running: boolean;
  onClose: () => void;
  viewControl: ReactNode;
  collapsed?: boolean;
  fullScreen?: boolean;
  compactActions?: boolean;
  pageProtocol?: string;
  onCollapse?: () => void;
  onPopOut?: () => void;
}) {
  const session = usePreviewSession(target.previewId);
  const { data: live } = usePreview(target.previewId);
  const preview = live ?? session.data?.preview ?? null;
  const status = paneStatus(target.previewId, live, session);
  const ready = session.data?.status === "ready" ? session.data : null;
  const frameUrl =
    status === "ready" && ready ? previewUrl(ready.frameUrl) : null;
  // postMessage is pinned to the origin the server says the frame is on.
  const frameOrigin =
    frameUrl && ready?.frameOrigin === frameUrl.origin ? frameUrl.origin : null;
  const blockedMixedContent =
    !!frameUrl && isMixedContentUrl(frameUrl, pageProtocol);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [reload, setReload] = useState(0);
  const [frameLoad, setFrameLoad] = useState<{
    key: number;
    status: "ready" | "error" | "timeout";
  } | null>(null);
  const [markup, setMarkup] = useState(false);
  const [picking, setPicking] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [view, setView] = useState(0);
  const [dimensions, setDimensions] = useState("");
  const [editor, setEditor] = useState<PreviewNote | null>(null);
  const [notes, setNotes] = useState<PreviewNote[]>([]);
  const [message, setMessage] = useState("");
  const [list, setList] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [receipt, setReceipt] = useState("");
  const [blocked, setBlocked] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const restoreToggleFocus = useRef(false);

  const currentLoad = frameLoad?.key === reload ? frameLoad.status : null;
  const state: "loading" | "ready" | "failed" | "unavailable" =
    status === "waking"
      ? "loading"
      : status !== "ready"
        ? "unavailable"
        : !frameUrl || blockedMixedContent
          ? "failed"
          : currentLoad === "ready"
            ? "ready"
            : currentLoad === "error" || currentLoad === "timeout"
              ? "failed"
              : "loading";
  const mountFrame =
    !!frameUrl && !blockedMixedContent && currentLoad !== "error";
  const failure: Failure | null =
    state === "unavailable"
      ? unavailableFailure(
          status as Exclude<PaneStatus, "waking" | "ready">,
          session.data
        )
      : state === "failed"
        ? blockedMixedContent
          ? FAILURES.mixedContent
          : FAILURES.frame
        : null;
  // Opening a new tab only helps when /open could get further than this pane.
  const canOpen =
    status !== "closed" && status !== "proxy_unavailable" && !!preview;
  const openUrl = preview?.openUrl ?? previewOpenUrl(target.previewId);
  const runsOn = preview ? previewLocation(preview) : "";
  const title = preview?.title ?? target.title;

  const source: FeedbackSource = {
    previewId: target.previewId,
    title,
    port: preview?.port ?? 0,
    startPath: redactUrl(preview?.path ?? "/"),
  };
  const send = useSendFeedback(target.agentId, source, (status) => {
    setNotes([]);
    setMessage("");
    setReceipt(status);
    setMarkup(false);
  });
  const busy = send.isPending || picking;
  const screenshotLimit =
    notes.filter((n) => n.screenshot).length >= PREVIEW_SCREENSHOT_LIMIT;

  useEffect(() => {
    if (state !== "ready") setMarkup(false);
  }, [state]);

  useEffect(() => {
    if (!frame) return;
    const onError = () => setFrameLoad({ key: reload, status: "error" });
    frame.addEventListener("error", onError);
    return () => frame.removeEventListener("error", onError);
  }, [frame, reload]);

  useEffect(() => {
    if (state !== "loading" || status !== "ready") return;
    const timer = window.setTimeout(
      () => setFrameLoad({ key: reload, status: "timeout" }),
      PREVIEW_LOAD_TIMEOUT_MS
    );
    return () => window.clearTimeout(timer);
  }, [reload, state, status]);

  // Markers belong to a particular viewport. Keep earlier notes in the
  // review list, without painting them over a reflow or a different page.
  useEffect(() => {
    if (!frame) return;
    let width = frame.clientWidth;
    let height = frame.clientHeight;
    const observer = new ResizeObserver(() => {
      if (!frame.clientWidth || !frame.clientHeight) return;
      if (
        width &&
        height &&
        (width !== frame.clientWidth || height !== frame.clientHeight)
      )
        setView((n) => n + 1);
      width = frame.clientWidth;
      height = frame.clientHeight;
      setDimensions(`${width} × ${height}`);
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frame]);

  useEffect(() => {
    if (markup || !frame || !notes.some((note) => note.view === view)) return;
    const invalidate = () => setView((n) => n + 1);
    const doc = frameOrigin === location.origin ? frame.contentDocument : null;
    if (!doc) {
      // We can't observe keyboard navigation or scrolling across origins.
      invalidate();
      return;
    }
    frame.addEventListener("pointerenter", invalidate);
    doc.addEventListener("focusin", invalidate);
    // Scroll events from nested containers don't bubble.
    doc.addEventListener("scroll", invalidate, true);
    return () => {
      frame.removeEventListener("pointerenter", invalidate);
      doc.removeEventListener("focusin", invalidate);
      doc.removeEventListener("scroll", invalidate, true);
    };
  }, [frame, frameOrigin, markup, notes, view]);

  useEffect(() => {
    if (editor || !restoreToggleFocus.current) return;
    restoreToggleFocus.current = false;
    toggle.current?.focus();
  }, [editor]);

  function edit(note: PreviewNote) {
    restoreToggleFocus.current = false;
    setList(false);
    setEditor(note);
    setReceipt("");
  }
  function finish(next?: PreviewNote[]) {
    if (next) {
      setNotes(next);
      if (!next.length) setMessage("");
      send.reset();
    }
    restoreToggleFocus.current = true;
    setEditor(null);
  }

  const mobileToolbar = !!onCollapse || fullScreen;
  const markupControl = (
    <Button
      ref={toggle}
      size="xs"
      variant="ghost"
      aria-label="Markup"
      pressed={markup}
      disabled={busy || !!editor || state !== "ready" || !frameOrigin}
      onClick={() => {
        setReceipt("");
        setMarkup(!markup);
      }}
    >
      <Pencil />
      Markup
    </Button>
  );
  // The listener may have gone idle or moved: wake it again, then remount.
  function handleReload() {
    setMarkup(false);
    setBlocked(false);
    setFrameLoad(null);
    setReload((n) => n + 1);
    if (status !== "closed") void session.refetch();
  }

  return (
    <>
      <PreviewToolbar
        title={title}
        host={runsOn}
        health={
          status === "closed"
            ? "closed"
            : state === "ready"
              ? "live"
              : state === "loading"
                ? "loading"
                : "failed"
        }
        dimensions={dimensions}
        openUrl={canOpen ? openUrl : null}
        canReload={status !== "closed"}
        viewControl={viewControl}
        markupControl={markupControl}
        fullScreen={fullScreen}
        collapsed={collapsed}
        compactActions={compactActions}
        onCollapse={onCollapse}
        onPopOut={
          !onPopOut || status === "closed"
            ? undefined
            : () => {
                const opened = openPreviewWindow(target);
                setBlocked(!opened);
                if (opened) onPopOut();
              }
        }
        onClose={() => (notes.length || editor ? setDiscard(true) : onClose())}
        onReload={handleReload}
        busy={busy}
        editing={!!editor}
        noteCount={notes.length}
      />
      {blocked && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 px-3 text-body-sm text-warning"
        >
          Allow pop-ups to open a preview window.
          <IconButton
            size="icon-sm"
            label="Dismiss"
            onClick={() => setBlocked(false)}
          >
            <X />
          </IconButton>
        </div>
      )}
      <div
        className={cn(
          "relative mx-1.5 mb-1.5 min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-background",
          collapsed && "hidden"
        )}
      >
        {mountFrame && frameUrl && (
          <iframe
            ref={setFrame}
            key={reload}
            src={frameUrl.href}
            title={`Live preview of ${title}`}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms"
            tabIndex={markup || state === "failed" ? -1 : 0}
            aria-hidden={state === "failed" || undefined}
            className={cn(
              "h-full w-full border-0 transition-opacity duration-[180ms] ease-out motion-reduce:transition-none",
              state === "loading" && "opacity-0",
              state === "failed" && "invisible pointer-events-none",
              markup && "pointer-events-none"
            )}
            onLoad={() => {
              setView((n) => n + 1);
              setFrameLoad({ key: reload, status: "ready" });
            }}
          />
        )}
        {state === "loading" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-2 bg-background text-body-sm text-muted-foreground">
            <Spinner />
            Loading preview…
          </div>
        )}
        {failure && (
          <div
            role="alert"
            className="absolute inset-0 flex overflow-y-auto bg-background p-4 text-center"
          >
            <div className="m-auto flex w-full max-w-full flex-col items-center gap-3">
              <failure.icon
                aria-hidden="true"
                className="size-6 shrink-0 text-muted-foreground"
              />
              <div className="min-w-0 max-w-full space-y-0.5">
                <p className="text-body-sm font-medium text-foreground">
                  {failure.title}
                </p>
                {runsOn && (
                  <p className="truncate font-mono text-label-sm text-muted-foreground">
                    {runsOn}
                  </p>
                )}
              </div>
              {((failure.open && canOpen) || failure.retry) && (
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {failure.open && canOpen && (
                    <Button size="sm" variant="primary" asChild>
                      <a
                        href={openUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <ExternalLink /> Open in a new tab
                      </a>
                    </Button>
                  )}
                  {failure.retry && (
                    <Button
                      size="sm"
                      variant={failure.open && canOpen ? "ghost" : "primary"}
                      onClick={handleReload}
                    >
                      <RotateCw /> Retry
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        {frame && markup && frameOrigin && (
          <PreviewMarkup
            key={view}
            frame={frame}
            origin={frameOrigin}
            view={view}
            notes={notes}
            editor={editor}
            disabled={busy}
            screenshotLimit={screenshotLimit}
            onPicking={setPicking}
            onEdit={edit}
            onReady={setInspecting}
            onExit={() => {
              setMarkup(false);
              toggle.current?.focus();
            }}
          />
        )}
        {picking && (
          <div
            role="status"
            className="pointer-events-none absolute bottom-2 right-2 flex items-center gap-1 rounded-md bg-background p-1 text-label-sm"
          >
            <Spinner /> Preparing note…
          </div>
        )}
        {send.isError && !editor && !picking && (
          <Alert
            className="absolute inset-x-3 bottom-3 bg-background shadow-elev-floating"
            title="Couldn’t confirm the post."
            error={send.error}
          />
        )}
      </div>
      <footer
        className={cn(
          "flex min-h-[50px] shrink-0 items-center gap-2 px-2 pb-1.5 [container-type:inline-size]",
          editor && mobileToolbar && "invisible",
          (collapsed || (!markup && !notes.length && !receipt)) && "hidden"
        )}
      >
        {notes.length > 0 && (
          <Popover open={list} onOpenChange={setList}>
            <PopoverTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy || !!editor}
                aria-label={`Review ${notes.length} ${notes.length === 1 ? "note" : "notes"}`}
              >
                <MessageCircle />
                {notes.length}
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" className="space-y-1 p-2">
              {notes.map((note) => (
                <RowButton
                  key={note.id}
                  className="p-2 text-body-sm"
                  onClick={() => {
                    setMarkup(true);
                    edit(note);
                  }}
                >
                  <span
                    className={cn(
                      "flex size-6 shrink-0 items-center justify-center rounded-full text-seat-foreground",
                      seatClasses(note.number).chip
                    )}
                  >
                    {note.number}
                  </span>
                  {note.screenshot && (
                    <Camera
                      className="size-icon-sm shrink-0"
                      aria-label="Screenshot attached"
                    />
                  )}
                  <span className="min-w-0 flex-1 break-words">
                    {note.note}
                    <span className="block truncate text-label-xs text-muted-foreground">
                      {(note.kind === "element" &&
                        (note.context?.element?.accessibleName ||
                          note.context?.element?.text)) ||
                        `${note.width ? "Area" : "Pin"} · ${note.viewport.width} × ${note.viewport.height}`}
                    </span>
                  </span>
                </RowButton>
              ))}
            </PopoverContent>
          </Popover>
        )}
        {notes.length > 0 ? (
          <>
            <div className="relative h-9 min-w-0 flex-1 pointer-coarse:h-11">
              <Textarea
                dense
                rows={1}
                className={cn(
                  "absolute bottom-0 h-full min-h-0 resize-none overflow-hidden bg-card py-0.5 leading-8 pointer-coarse:leading-10",
                  "focus:h-28 focus:overflow-y-auto focus:bg-background focus:py-1.5 focus:leading-6",
                  "transition-[height,padding,line-height,background-color,box-shadow] duration-[180ms] ease-out motion-reduce:transition-none"
                )}
                aria-label="Optional message for this batch"
                placeholder="Message…"
                disabled={busy || !!editor}
                value={message}
                onBlur={(event) => {
                  event.currentTarget.scrollTop = 0;
                }}
                onChange={(event) => setMessage(event.currentTarget.value)}
              />
            </div>
            {!running && (
              <span className="max-w-[25%] truncate text-label-sm text-muted-foreground">
                Agent stopped
              </span>
            )}
            <Button
              variant="primary"
              size="sm"
              pending={send.isPending}
              disabled={!running || !!editor || picking}
              onClick={() => send.send(notes, message)}
              aria-label={`Send feedback to ${agentName}`}
            >
              <Send />
              {send.isError ? "Retry" : "Send"}
            </Button>
          </>
        ) : (
          <span
            role="status"
            className="min-w-0 flex-1 px-1.5 text-label-sm text-muted-foreground"
          >
            {receipt ||
              (inspecting
                ? "Pick an element or drag a box"
                : "Pin a point or drag a box")}
          </span>
        )}
      </footer>
      {editor && (
        // In the dock the editor can use the feedback bar's space as well.
        // Keep the underlying viewport stable so pins stay on their target.
        <div
          className={cn(
            "pointer-events-none absolute inset-x-1.5 top-12",
            mobileToolbar ? "bottom-0" : "bottom-14",
            onCollapse && "preview-docked-note",
            collapsed && "hidden"
          )}
        >
          <NoteEditor
            key={editor.id}
            draft={editor}
            screenshotLimit={screenshotLimit}
            preview={source}
            saved={notes.some((n) => n.id === editor.id)}
            onSave={(note) =>
              finish(
                [...notes.filter((n) => n.id !== note.id), note].sort(
                  (a, b) => a.number - b.number
                )
              )
            }
            onDelete={() => finish(notes.filter((n) => n.id !== editor.id))}
            onCancel={() => finish()}
          />
        </div>
      )}
      <ConfirmDialog
        open={discard}
        onOpenChange={setDiscard}
        title="Discard preview notes?"
        description={
          message.trim()
            ? "Closing this preview removes your notes and message."
            : "Closing this preview removes your unsent notes."
        }
        confirmLabel="Discard notes"
        errorTitle="Couldn’t close preview."
        onConfirm={onClose}
      />
    </>
  );
}
