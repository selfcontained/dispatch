import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useReleaseStream } from "@/hooks/use-release-stream";
import { UpdatesCheckPanel } from "./updates-check-panel";
import { RestartDesignPreview } from "./restart-design-preview";

/** Loaded only by Vite's dev build, behind ?simulateUpdate. */
export default function UpdatePreview(): JSX.Element {
  return new URLSearchParams(window.location.search).has("simulateRestart") ? (
    <RestartDesignPreview />
  ) : (
    <ReleaseUpdatePreview />
  );
}

function ReleaseUpdatePreview(): JSX.Element {
  const server = useRef<"old" | "offline" | "ready">("old");
  const source = useRef<EventSource | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const [running, setRunning] = useState(false);
  const transport = useMemo(
    () => ({
      fetchStatus: (async () => {
        if (server.current === "offline")
          throw new TypeError("Simulated server offline");
        const version = server.current === "ready" ? "9.9.9" : "9.9.8";
        return Response.json({
          version,
          tag: `v${version}`,
          deployedAt: new Date().toISOString(),
        });
      }) as typeof fetch,
      createStream: () => {
        source.current = {
          onmessage: null,
          onerror: null,
          close() {},
        } as unknown as EventSource;
        return source.current;
      },
    }),
    []
  );
  const stream = useReleaseStream("update", transport);
  const clear = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
  };
  useEffect(() => clear, []);

  const step = (
    progress: { step: string; label: string; bytes?: number },
    phase: "deploying" | "restarting"
  ) =>
    stream.setJob((prev) =>
      prev?.jobType === "update"
        ? {
            ...prev,
            phase,
            log: [...prev.log, `==> ${progress.label}`],
            progress: {
              step: progress.step,
              label: progress.label,
              bytesReceived: progress.bytes ?? null,
              totalBytes: progress.bytes === undefined ? null : 100e6,
            },
          }
        : prev
    );
  // The new server answers the stream knowing nothing of the old one's job.
  const finish = () => {
    clear();
    server.current = "ready";
    step({ step: "restarting-service", label: "Restarting" }, "restarting");
    timers.current.push(
      setTimeout(
        () =>
          source.current?.onmessage?.({
            data: JSON.stringify({ type: "snapshot", job: null }),
          } as MessageEvent),
        1000
      )
    );
  };
  const start = (longWait: boolean) => {
    setRunning(true);
    server.current = "old";
    stream.setJob({
      jobType: "update",
      versionType: null,
      phase: "fetching",
      startedAt: new Date().toISOString(),
      tag: "v9.9.9",
      log: ["==> confirming release v9.9.9"],
      runUrl: null,
      error: null,
      progress: { step: "fetching-tags", label: "Confirming release" },
    });
    const later = (ms: number, action: () => void) =>
      timers.current.push(setTimeout(action, ms));
    [10, 42, 76, 100].forEach((percent, index) =>
      later(1000 + index * 800, () =>
        step(
          {
            step: "downloading-artifact",
            label: "Downloading release package",
            bytes: percent * 1e6,
          },
          "deploying"
        )
      )
    );
    later(5000, () =>
      step(
        { step: "validating-artifact", label: "Verifying the download" },
        "deploying"
      )
    );
    later(8000, () => {
      server.current = "offline";
      step({ step: "restarting-service", label: "Restarting" }, "restarting");
    });
    if (!longWait) later(12000, finish);
  };
  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-border p-4">
        <span className="text-body-sm text-muted-foreground">
          Simulated update. Completion reloads this page.
        </span>
        <Button disabled={running} onClick={() => start(false)}>
          Simulate update
        </Button>
        <Button disabled={running} onClick={() => start(true)}>
          Simulate long wait
        </Button>
        <Button disabled={!running} onClick={finish}>
          Finish simulation
        </Button>
      </div>
      <div className="p-6">
        <UpdatesCheckPanel
          currentTag="v9.9.8"
          updatedTag={null}
          releaseUrl={null}
          updateJob={running ? stream.job : null}
          infoLoading={false}
          infoProgress={null}
          infoError={null}
          lastCheckMessage={null}
          displayInfo={null}
          updateError={null}
          onCheckForUpdates={() => stream.setJob(null)}
          onUpdate={() => start(false)}
          onDismiss={() => stream.setJob(null)}
        />
      </div>
    </div>
  );
}
