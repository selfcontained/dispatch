import { AgentPreviewButton } from "./agent-preview";
import { PreviewWorkspace } from "./live-preview/workspace";
import type { PreviewTarget } from "./live-preview/target";
import { BackgroundWorkButton } from "./background-work-button";
import { AgentChatNavigation } from "./agent-chat-navigation";
import { agentScopeProjectId } from "@/lib/agent-lineage";
import { useProjects } from "@/hooks/use-projects";
import { ProjectIcon } from "./project-location";
import { ScheduledMessagesButton } from "./scheduled-messages-button";
import { useAtom } from "jotai";
import {
  chatShowBackgroundTurnsAtom,
  chatShowLastMessageAtom,
  chatShowProgressTextAtom,
} from "@/lib/store";
import { useEffect, useState } from "react";
import { Hash, Settings } from "lucide-react";

import { PendingInputsButton } from "./chat/pending-inputs-button";
import { ChatPane } from "@/components/app/chat/chat-pane";
import { type Agent } from "@/components/app/types";
import { agentSwitchValidationMode } from "@/lib/agent-switch-validation";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { IconButton } from "@/components/ui/icon-button";

/** The Chat options popover in the Agent pane header. */
export function ChatFiltersButton(): JSX.Element {
  const [showLastMessage, setShowLastMessage] = useAtom(
    chatShowLastMessageAtom
  );
  const [showProgressText, setShowProgressText] = useAtom(
    chatShowProgressTextAtom
  );
  const [showBackground, setShowBackground] = useAtom(
    chatShowBackgroundTurnsAtom
  );
  const filtersLabel = "Chat options";
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton
          size="icon-sm"
          label={filtersLabel}
          data-testid="chat-filters-trigger"
          className="rounded-full"
        >
          <Settings data-testid="chat-filters-icon" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-64 p-3"
        data-testid="chat-filters-popover"
      >
        <div className="mb-2 text-body-sm font-semibold text-foreground">
          Chat options
        </div>
        <label
          htmlFor="show-last-message"
          className="flex cursor-pointer items-center justify-between gap-4 rounded-md px-1 py-1.5"
        >
          <span className="min-w-0">
            <span className="block text-body-md font-medium text-foreground">
              Your last message
            </span>
            <span className="block text-body-sm text-muted-foreground">
              Keep your request visible above the stream.
            </span>
          </span>
          <Switch
            id="show-last-message"
            checked={showLastMessage}
            onCheckedChange={setShowLastMessage}
            aria-label="Your last message"
            data-testid="show-last-message-switch"
          />
        </label>
        <label
          htmlFor="show-progress-text"
          className="flex cursor-pointer items-center justify-between gap-4 rounded-md px-1 py-1.5"
        >
          <span className="min-w-0">
            <span className="block text-body-md font-medium text-foreground">
              Show progress text
            </span>
            <span className="block text-body-sm text-muted-foreground">
              Read updates as the agent works. Off shows a short summary
              instead.
            </span>
          </span>
          <Switch
            id="show-progress-text"
            checked={showProgressText}
            onCheckedChange={setShowProgressText}
            aria-label="Show progress text"
          />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-md px-1 py-1.5">
          <span className="text-body-md font-medium">
            Show background turns
          </span>
          <Switch
            checked={showBackground}
            onCheckedChange={setShowBackground}
            aria-label="Show background turns"
          />
        </label>
      </PopoverContent>
    </Popover>
  );
}

export type AgentPaneProps = {
  agentId: string | null;
  agent: Agent | null;
  agents?: Agent[];
  /** The pane is on screen (its tab is active, or it sits in a split). */
  active: boolean;
  /**
   * Render the pane's own header row (agent name + filters). A split pane
   * has a header of its own and puts `ChatFiltersButton` there instead.
   */
  header: boolean;
  preview?: PreviewTarget | null;
  onClosePreview?: () => void;
  openLightbox: (fileId: number, order?: number[]) => void;
  /** Opens the Changes tab on a file (a review finding's path). */
  onOpenPath?: (path: string, line: number | null) => void;
  isMobile: boolean;
};

/** The Agent tab's contents: the agent's Chat feed and composer. */
export function AgentPane({
  agentId,
  agent,
  agents,
  active,
  header,
  preview,
  onClosePreview,
  openLightbox,
  onOpenPath,
  isMobile,
}: AgentPaneProps): JSX.Element {
  const [mountedAgentId, setMountedAgentId] = useState(agentId);
  const { data: projects = [] } = useProjects();
  // A child is shown under its parent's card, so it takes that card's project.
  const scopedProjectId = agent
    ? agentScopeProjectId(agent, agents ?? [])
    : undefined;
  const project = projects.find((p) => p.id === scopedProjectId);

  // Route changes should paint the newly selected agent before mounting its
  // cached feed. Rendering a large cached stream in the navigation commit
  // otherwise leaves the previous agent selected until that work finishes.
  useEffect(() => {
    if (agentSwitchValidationMode === "before") return;
    if (mountedAgentId === agentId) return;
    let timer: number | undefined;
    const frame = window.requestAnimationFrame(() => {
      timer = window.setTimeout(() => setMountedAgentId(agentId), 0);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [agentId, mountedAgentId]);

  return (
    <div
      className="flex h-full min-h-0 min-w-0 max-w-full flex-col overflow-hidden"
      data-agent-pane=""
      data-testid="agent-pane"
    >
      {header ? (
        <div
          className="flex min-h-8 shrink-0 items-center justify-between gap-2 border-b border-border-subtle py-0 pl-3 pr-2 md:py-1.5"
          data-testid="agent-pane-header"
          style={
            project
              ? {
                  background: `linear-gradient(90deg, ${project.color}28, ${project.color}0d)`,
                  boxShadow: `inset 3px 0 ${project.color}`,
                }
              : undefined
          }
        >
          <span className="flex min-w-0 items-center gap-1 text-body-sm font-medium text-foreground">
            {project ? (
              <ProjectIcon
                project={project}
                className="h-5 w-5"
                fallback={
                  <Hash className="h-3.5 w-3.5 text-muted-foreground" />
                }
              />
            ) : (
              <Hash className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{agent?.name ?? "Agent"}</span>
          </span>
          {agentSwitchValidationMode ? (
            <span
              className="text-label-xs text-muted-foreground"
              data-testid="agent-switch-validation-mode"
            >
              Validation: {agentSwitchValidationMode} fix
            </span>
          ) : null}
          <div className="flex shrink-0 items-center gap-1">
            {agentId && onClosePreview && !preview && (
              <AgentPreviewButton agentId={agentId} />
            )}
            <PendingInputsButton key={agentId} agentId={agentId} />
            <BackgroundWorkButton
              key={`background-${agentId}`}
              agentId={agentId}
            />
            <ScheduledMessagesButton
              key={`schedules-${agentId}`}
              agentId={agentId}
            />
            <ChatFiltersButton />
          </div>
        </div>
      ) : null}
      <AgentChatNavigation
        agentId={agentId}
        parentId={agent?.parentAgentId ?? null}
      />
      <PreviewWorkspace
        target={preview ?? null}
        agentName={agent?.name ?? "Agent"}
        running={agent?.status === "running"}
        onClose={() => onClosePreview?.()}
      >
        {(visible, compact) => (
          <div className="relative min-h-0 min-w-0 max-w-full flex-1 overflow-hidden">
            {/*
             * Keyed per agent: the pane's dismissed question, send error and
             * scroll position are agent-local, and a direct /agents/a →
             * /agents/b transition must not carry them across.
             */}
            {agentSwitchValidationMode === "before" ||
            mountedAgentId === agentId ? (
              <ChatPane
                key={agentId ?? "none"}
                agentId={agentId}
                agent={agent}
                agents={agents}
                active={active && visible}
                compact={compact}
                openLightbox={openLightbox}
                onOpenPath={onOpenPath}
                isMobile={isMobile}
              />
            ) : (
              <div
                className="flex h-full items-center justify-center text-body-md text-muted-foreground"
                data-testid="agent-chat-opening"
              >
                Opening chat…
              </div>
            )}
          </div>
        )}
      </PreviewWorkspace>
    </div>
  );
}
