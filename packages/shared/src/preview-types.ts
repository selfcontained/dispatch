/**
 * Wire contract for Dispatch-managed live previews.
 *
 * A preview is a logical record (`prv_…`) of a loopback dev server on an
 * agent's runner. Opening one never binds anything; a browser asks
 * `POST /api/v1/previews/:id/session` (or navigates to `openUrl`) to wake an
 * ephemeral proxy listener, which reaches the target only through the
 * runner's port tunnel.
 */

export type PreviewStatus = "open" | "closed";

/** Authoritative preview metadata, read without waking a listener. */
export type PreviewMetadata = {
  id: string;
  agentId: string;
  runnerId: string;
  /** The runner's display name; null when the runner is gone. */
  runnerLabel: string | null;
  title: string;
  /** The target port on the runner. */
  port: number;
  /** Logical start path (relative, begins with `/`). */
  path: string;
  status: PreviewStatus;
  /** Stable Dispatch route: `/api/v1/previews/<id>/open`. */
  openUrl: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
};

/** `GET /api/v1/previews?ids=a,b` — ids the caller cannot see are omitted. */
export type PreviewBatchResponse = {
  previews: Record<string, PreviewMetadata>;
};

/** Why a preview cannot be shown right now. */
export type PreviewUnavailableStatus =
  | "closed"
  | "runner_offline"
  | "runner_upgrade_required"
  | "proxy_unavailable"
  | "unreachable"
  | "blocked";

/** `POST /api/v1/previews/:id/session` (waking). */
export type PreviewSessionResponse =
  | {
      status: "ready";
      /** Absolute URL to load in the iframe (proxy origin + preview path). */
      frameUrl: string;
      /** The proxy listener's origin; validate `postMessage` against it. */
      frameOrigin: string;
      preview: PreviewMetadata;
    }
  | {
      status: PreviewUnavailableStatus;
      preview: PreviewMetadata;
      /** A short machine-readable detail, e.g. `password_required`. */
      reason?: string;
    };

/** `GET /api/v1/agents/:id/preview` — the agent's current posted preview. */
export type AgentPreviewResponse = {
  preview: {
    id: string;
    /** Same as `openUrl`. */
    url: string;
    title: string;
    port: number;
    path: string;
    runnerLabel: string | null;
    status: PreviewStatus;
  } | null;
};

/** SSE members for preview lifecycle (part of `SharedUiEvent`). */
export type PreviewUiEvent =
  | { type: "preview.updated"; preview: PreviewMetadata }
  | { type: "preview.closed"; previewId: string; agentId: string };

export function previewOpenUrl(previewId: string): string {
  return `/api/v1/previews/${encodeURIComponent(previewId)}/open`;
}

/** `prv_` followed by url-safe characters. */
export function isPreviewId(value: unknown): value is string {
  return typeof value === "string" && /^prv_[A-Za-z0-9_-]{8,64}$/.test(value);
}
