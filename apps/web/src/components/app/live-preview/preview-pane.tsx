import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ExternalLink,
  MessageCircle,
  MonitorOff,
  Pencil,
  RotateCw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { redactUrl } from "@dispatch/browser-extension/src/lib/element-context";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { IconButton } from "@/components/ui/icon-button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { RowButton } from "@/components/ui/row-button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { seatClasses } from "@/lib/agent-seat";
import { cn } from "@/lib/utils";
import { useSendFeedback, type PreviewNote } from "./feedback";
import { PreviewToolbar } from "./preview-toolbar";
import { openPreviewWindow } from "./window";
import { PreviewMarkup } from "./markup";
import { isMixedContentUrl, previewUrl, type PreviewTarget } from "./target";

export const PREVIEW_LOAD_TIMEOUT_MS = 10_000;

type FailureReason = "mixed-content" | "failed";

const FAILURE_TITLES: Record<FailureReason, string> = {
  "mixed-content": "Preview requires HTTPS",
  failed: "Couldn’t load preview",
};

function NoteEditor({
  draft,
  previewUrl,
  saved,
  onSave,
  onDelete,
  onCancel,
}: {
  draft: PreviewNote;
  previewUrl: string;
  saved: boolean;
  onSave: (note: PreviewNote) => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(draft.note);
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
        if (text.trim()) onSave({ ...draft, note: text.trim() });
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
              previewUrl,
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
  const url = previewUrl(target.url)!;
  const blockedMixedContent = isMixedContentUrl(url, pageProtocol);
  const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
  const [reload, setReload] = useState(0);
  const [frameLoad, setFrameLoad] = useState<{
    key: number;
    status: "ready" | "error" | "timeout";
  } | null>(null);
  const [markup, setMarkup] = useState(false);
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
  const state: "loading" | "ready" | "failed" = blockedMixedContent
    ? "failed"
    : currentLoad === "ready"
      ? "ready"
      : currentLoad === "error" || currentLoad === "timeout"
        ? "failed"
        : "loading";
  const mountFrame = !blockedMixedContent && currentLoad !== "error";
  const failureReason: FailureReason | null =
    state === "failed"
      ? blockedMixedContent
        ? "mixed-content"
        : "failed"
      : null;

  const send = useSendFeedback(
    target.agentId,
    redactUrl(url.href),
    (status) => {
      setNotes([]);
      setMessage("");
      setReceipt(status);
      setMarkup(false);
    }
  );
  const busy = send.isPending;

  useEffect(() => {
    if (!frame) return;
    const onError = () => setFrameLoad({ key: reload, status: "error" });
    frame.addEventListener("error", onError);
    return () => frame.removeEventListener("error", onError);
  }, [frame, reload]);

  useEffect(() => {
    if (state !== "loading") return;
    const timer = window.setTimeout(
      () => setFrameLoad({ key: reload, status: "timeout" }),
      PREVIEW_LOAD_TIMEOUT_MS
    );
    return () => window.clearTimeout(timer);
  }, [reload, state]);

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
    const doc = frame.contentDocument;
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
  }, [frame, markup, notes, view]);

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
      size="sm"
      aria-label="Markup"
      pressed={markup}
      disabled={busy || !!editor || state !== "ready"}
      onClick={() => {
        setReceipt("");
        setMarkup(!markup);
      }}
    >
      <Pencil />
      <span
        className={cn(
          notes.length > 0 &&
            !mobileToolbar &&
            "hidden [@container(min-width:440px)]:inline"
        )}
      >
        Markup
      </span>
    </Button>
  );
  function handleReload() {
    setMarkup(false);
    setBlocked(false);
    setFrameLoad(null);
    setReload((n) => n + 1);
  }

  return (
    <>
      <PreviewToolbar
        target={target}
        host={url.host}
        viewControl={viewControl}
        markupControl={mobileToolbar && markupControl}
        fullScreen={fullScreen}
        collapsed={collapsed}
        compactActions={compactActions}
        onCollapse={onCollapse}
        onPopOut={
          onPopOut &&
          (() => {
            const opened = openPreviewWindow(target);
            setBlocked(!opened);
            if (opened) onPopOut();
          })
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
          "relative mx-1.5 mb-1.5 min-h-0 flex-1 overflow-hidden rounded-lg border border-primary/line-strong bg-background",
          collapsed && "hidden"
        )}
      >
        {mountFrame && (
          <iframe
            ref={setFrame}
            key={reload}
            src={target.url}
            title={`Live preview of ${target.title}`}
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
        {failureReason && (
          <div
            role="alert"
            className="absolute inset-0 flex overflow-y-auto bg-background p-4 text-center"
          >
            <div className="m-auto flex w-full max-w-full flex-col items-center gap-3">
              <MonitorOff
                aria-hidden="true"
                className="size-6 shrink-0 text-muted-foreground"
              />
              <div className="min-w-0 max-w-full space-y-0.5">
                <p className="text-body-sm font-medium text-foreground">
                  {FAILURE_TITLES[failureReason]}
                </p>
                <p className="truncate font-mono text-label-sm text-muted-foreground">
                  {url.host}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" variant="primary" asChild>
                  <a
                    href={target.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink /> Open in a new tab
                  </a>
                </Button>
                {!blockedMixedContent && (
                  <Button size="sm" variant="ghost" onClick={handleReload}>
                    <RotateCw /> Retry
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
        {frame && markup && (
          <PreviewMarkup
            key={view}
            frame={frame}
            origin={url.origin}
            view={view}
            notes={notes}
            editor={editor}
            disabled={busy}
            onEdit={edit}
            onReady={setInspecting}
            onExit={() => {
              setMarkup(false);
              toggle.current?.focus();
            }}
          />
        )}
        {send.isError && !editor && (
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
          (collapsed ||
            (mobileToolbar && !markup && !notes.length && !receipt)) &&
            "hidden"
        )}
      >
        {!mobileToolbar && markupControl}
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
              pending={busy}
              disabled={!running || !!editor}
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
            className="ml-auto min-w-0 text-label-sm text-muted-foreground"
          >
            {receipt ||
              (markup
                ? inspecting
                  ? "Pick an element or drag a box"
                  : "Pin a point or drag a box"
                : dimensions)}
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
            previewUrl={redactUrl(url.href)}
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
