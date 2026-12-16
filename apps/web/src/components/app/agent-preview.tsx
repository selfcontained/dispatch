import { useQuery } from "@tanstack/react-query";
import { useAtom } from "jotai";
import { Monitor } from "lucide-react";
import { isPreviewId, type AgentPreviewResponse } from "@dispatch/shared";
import { PreviewLink } from "./live-preview/preview-link";
import { Button } from "@/components/ui/button";
import { useOpenPreview } from "./live-preview/target";
import { api } from "@/lib/api";
import { hiddenAgentPreviewsAtomFamily } from "@/lib/store";

function useAgentPreview(agentId: string) {
  const { data } = useQuery({
    queryKey: ["agent-preview", agentId],
    queryFn: ({ signal }) =>
      api<AgentPreviewResponse>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/preview`,
        { signal }
      ),
  });
  const preview = data?.preview;
  return preview?.status === "open" && isPreviewId(preview.id) ? preview : null;
}

export function AgentPreviewButton({ agentId }: { agentId: string }) {
  const preview = useAgentPreview(agentId);
  const open = useOpenPreview(agentId, preview?.id, preview?.title);
  if (!open) return null;
  return (
    <Button size="xs" variant="ghost" tone="primary" onClick={open}>
      <Monitor /> Preview
    </Button>
  );
}

export function AgentPreview({
  agentId,
  onOpen,
}: {
  agentId: string;
  onOpen?: () => void;
}) {
  const [hidden, setHidden] = useAtom(hiddenAgentPreviewsAtomFamily(agentId));
  const preview = useAgentPreview(agentId);
  if (!preview || hidden.includes(preview.id)) return null;
  return (
    <PreviewLink
      placement="sidebar"
      agentId={agentId}
      previewId={preview.id}
      title={preview.title}
      openUrl={preview.url}
      status={preview.status}
      onOpen={onOpen}
      // Bounded: only the most recent dismissals matter.
      onDismiss={() => setHidden((ids) => [...ids, preview.id].slice(-20))}
    />
  );
}
