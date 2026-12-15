import { useQuery } from "@tanstack/react-query";
import { useAtom } from "jotai";
import { Monitor } from "lucide-react";
import { PreviewLink } from "./live-preview/preview-link";
import { Button } from "@/components/ui/button";
import { useOpenPreview } from "./live-preview/target";
import { api } from "@/lib/api";
import { hiddenAgentPreviewsAtomFamily } from "@/lib/store";

function useAgentPreview(agentId: string) {
  const { data } = useQuery({
    queryKey: ["agent-preview", agentId],
    queryFn: ({ signal }) =>
      api<{ preview: { url: string; title: string } | null }>(
        `/api/v1/agents/${agentId}/preview`,
        { signal }
      ),
  });
  return data?.preview;
}

export function AgentPreviewButton({ agentId }: { agentId: string }) {
  const preview = useAgentPreview(agentId);
  const open = useOpenPreview(agentId, preview?.url ?? "", preview?.title);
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
  if (!preview || hidden.includes(preview.url)) return null;
  return (
    <PreviewLink
      placement="sidebar"
      agentId={agentId}
      href={preview.url}
      title={preview.title}
      onOpen={onOpen}
      onDismiss={() => setHidden((urls) => [...urls, preview.url])}
    />
  );
}
