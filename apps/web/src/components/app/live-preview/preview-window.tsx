import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Navigate } from "react-router-dom";
import { agentListQuery } from "@/hooks/use-agents";
import { useTheme } from "@/hooks/use-theme";
import { PreviewPane } from "./preview-pane";
import { windowPreview } from "./window";

export function PreviewWindow() {
  useTheme();
  const [target] = useState(windowPreview);
  const { data: agent } = useQuery({
    ...agentListQuery,
    enabled: !!target,
    // This window is independent of the dashboard's event stream.
    refetchInterval: 30_000,
    select: (agents) => agents.find((a) => a.id === target?.agentId),
  });
  useEffect(() => {
    const previous = document.title;
    if (target) document.title = `${target.title} · Dispatch preview`;
    return () => {
      document.title = previous;
    };
  }, [target]);

  if (!target) return <Navigate to="/agents" replace />;
  return (
    <main className="flex h-full p-2">
      <section
        aria-label="Live preview"
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-primary/line-strong bg-primary/tint motion-safe:animate-sheet-fade-in"
      >
        <PreviewPane
          target={target}
          agentName={agent?.name ?? "Agent"}
          running={agent?.status === "running"}
          viewControl={
            <span className="mr-2 hidden max-w-[35%] truncate text-body-sm text-muted-foreground sm:block">
              Dispatch {agent && `· ${agent.name}`}
            </span>
          }
          onClose={() => window.close()}
        />
      </section>
    </main>
  );
}
