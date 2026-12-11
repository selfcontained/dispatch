import { createClientId } from "@/lib/client-id";
import { useCallback, useEffect, useRef, useState } from "react";
import { reloadApp } from "@/lib/pwa-update";
import { noteServerVersion } from "@/lib/version";
import { subscribeServerSnapshot } from "@/hooks/use-sse";

// Wire types are defined once on the server and imported type-only — esbuild
// erases these imports, so nothing from the server reaches the web bundle.
import type {
  CreatePhase,
  ReleaseJob,
  ReleasePhase,
  ReleaseProgress,
  ReleaseStreamEvent,
  ReleaseVersionType,
  UpdatePhase,
} from "../../../server/src/server/release-wire";
import type { ReleaseChannel } from "../../../server/src/release-info";

export type {
  CreatePhase,
  ReleaseChannel,
  ReleaseJob,
  ReleasePhase,
  ReleaseProgress,
  ReleaseVersionType,
  UpdatePhase,
};

export type ReleaseInfo = {
  currentTag: string | null;
  channel: ReleaseChannel;
  isAdmin: boolean;
  latestTag: string | null;
  updateAvailable: boolean;
  latestRelease: { tag: string; publishedAt: string; url: string } | null;
  unreleasedCount: number;
  commits: Array<{ sha: string; subject: string }>;
  refMissing?: boolean;
  /**
   * Set when refreshing origin/main in the authoring checkout failed —
   * unreleased-commit info is unknown, not zero.
   */
  unreleasedFetchError?: string | null;
};

export type ReleaseStatus = {
  tag: string | null;
  deployedAt: string | null;
};

/**
 * Apply a non-snapshot stream event to the previous job state. The
 * union narrowing keeps us honest: the `phase` event carries a broad
 * `ReleasePhase`, and we have to cast it to whichever variant `prev`
 * actually is — that cast is the one place "trust the wire" lives.
 */
export function applyStreamEvent(
  prev: ReleaseJob | null,
  event: Exclude<
    ReleaseStreamEvent,
    { type: "snapshot" } | { type: "info-progress" }
  >
): ReleaseJob | null {
  if (!prev) return prev;
  switch (event.type) {
    case "log":
      return { ...prev, log: [...prev.log, event.line] };
    case "log.rewind":
      return { ...prev, log: prev.log.slice(0, -event.count) };
    case "log.replace": {
      const updated = [...prev.log];
      if (updated.length > 0) {
        updated[updated.length - 1] = event.line;
      } else {
        updated.push(event.line);
      }
      return { ...prev, log: updated };
    }
    case "phase": {
      // The wire phase is a broad union; the variant's `phase` is
      // narrower. The server is the authority on which phase belongs
      // to which jobType, so we cast at the boundary per variant.
      const error = event.error ?? prev.error;
      if (prev.jobType === "create") {
        return { ...prev, phase: event.phase as CreatePhase, error };
      }
      return { ...prev, phase: event.phase as UpdatePhase, error };
    }
    case "progress":
      return { ...prev, progress: event.progress };
    case "runUrl":
      return { ...prev, runUrl: event.url };
    case "tag":
      return { ...prev, tag: event.tag };
  }
}

export type UseReleaseStreamResult = {
  status: ReleaseStatus | null;
  job: ReleaseJob | null;
  infoProgress: ReleaseProgress | null;
  streamClientId: string;
  connectStream: () => void;
  fetchStatus: () => Promise<void>;
  setJob: React.Dispatch<React.SetStateAction<ReleaseJob | null>>;
};

/**
 * "create" backs the admin Releases page (cutting a new release); "update"
 * backs the all-users Updates page (applying one). Each kind gets its own
 * SSE connection to a dedicated endpoint so the two features never share
 * job state — an in-flight release must never block, or be confused with,
 * an in-flight update, or vice versa.
 */
export type ReleaseStreamKind = "create" | "update";

export function useReleaseStream(
  kind: ReleaseStreamKind,
  transport?: {
    fetchStatus: typeof fetch;
    createStream: (url: string) => EventSource;
  }
): UseReleaseStreamResult {
  const statusFetch = transport?.fetchStatus ?? fetch;
  const createStream = transport?.createStream;
  const [status, setStatus] = useState<ReleaseStatus | null>(null);
  const [job, setJob] = useState<ReleaseJob | null>(null);
  const [infoProgress, setInfoProgress] = useState<ReleaseProgress | null>(
    null
  );

  const eventSourceRef = useRef<EventSource | null>(null);
  const jobRef = useRef<ReleaseJob | null>(null);
  jobRef.current = job;
  const clientIdRef = useRef<string>(createClientId());
  const restartingTagRef = useRef<string | null>(null);
  const verifyingRestartRef = useRef(false);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await statusFetch("/api/v1/release/status");
      noteServerVersion(res.headers.get("X-Dispatch-Version"));
      if (res.ok) setStatus((await res.json()) as ReleaseStatus);
    } catch {
      /* ignore */
    }
  }, [statusFetch]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const restartingTag =
    job?.jobType === "update" && job.phase === "restarting" ? job.tag : null;
  restartingTagRef.current = restartingTag;

  /**
   * A new server process is up and knows nothing of the job. What it is
   * running says how the update went.
   */
  const verifyRestarted = useCallback(async () => {
    const targetTag = restartingTagRef.current;
    if (!targetTag || verifyingRestartRef.current) return;
    verifyingRestartRef.current = true;
    try {
      const res = await statusFetch("/api/v1/app/version", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const { version } = (await res.json()) as { version: string | null };
      if (restartingTagRef.current !== targetTag) return;
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      if (`v${version}` !== targetTag) {
        setJob((prev) =>
          prev?.jobType === "update"
            ? {
                ...prev,
                phase: "failed",
                error: `Dispatch came back on v${version}`,
              }
            : prev
        );
        return;
      }
      noteServerVersion(res.headers.get("X-Dispatch-Version"));
      setJob((prev) =>
        prev ? { ...prev, phase: "done", tag: targetTag } : prev
      );
      await fetchStatus();
      void reloadApp();
    } catch {
      /* not answering yet; the next reconnect asks again */
    } finally {
      verifyingRestartRef.current = false;
    }
  }, [statusFetch, fetchStatus]);

  const connectStream = useCallback(() => {
    eventSourceRef.current?.close();
    const es = (createStream ?? ((url: string) => new EventSource(url)))(
      `/api/v1/release/${kind}/stream?clientId=${encodeURIComponent(clientIdRef.current)}`
    );
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const event = JSON.parse(e.data as string) as ReleaseStreamEvent;
      if (event.type === "snapshot") {
        if (event.job === null && restartingTagRef.current) {
          void verifyRestarted();
          return;
        }
        setJob(event.job);
        return;
      }
      if (event.type === "info-progress") {
        setInfoProgress(event.progress);
        return;
      }
      setJob((prev) => applyStreamEvent(prev, event));
    };

    es.onerror = () => {
      const current = jobRef.current;
      const keepForRestart =
        current?.jobType === "update" &&
        (current.phase === "restarting" || current.phase === "deploying");
      if (keepForRestart) {
        setJob((prev) =>
          prev?.jobType === "update" ? { ...prev, phase: "restarting" } : prev
        );
      }
      // During a server restart, leave EventSource open when it is natively
      // reconnecting (`CONNECTING`) so the fresh snapshot after restart drives
      // completion with zero polling. Only close when it is not restarting or
      // the browser gave up (`CLOSED`).
      if (!keepForRestart || es.readyState === EventSource.CLOSED) {
        es.close();
        if (eventSourceRef.current === es) eventSourceRef.current = null;
      }
    };
  }, [kind, createStream, verifyRestarted]);

  // The update stream does not outlive the server. When the app's event
  // stream comes back mid-update, reopen it: its snapshot says whether the
  // same process is still working, or a new one has taken over.
  const updating =
    job?.jobType === "update" && job.phase !== "done" && job.phase !== "failed";
  useEffect(() => {
    if (!updating) return;
    return subscribeServerSnapshot(connectStream);
  }, [updating, connectStream]);

  useEffect(() => {
    connectStream();
    return () => {
      eventSourceRef.current?.close();
    };
  }, [connectStream]);

  return {
    status,
    job,
    infoProgress,
    streamClientId: clientIdRef.current,
    connectStream,
    fetchStatus,
    setJob,
  };
}
