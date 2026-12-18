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
  streamTextSizeAtom,
  streamTextSizes,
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
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { IconButton } from "@/components/ui/icon-button";

/** The Chat options popover in the Agent pane header. */
export function ChatFiltersButton(): JSX.Element {
  const [open, setOpen] = useState(false);
  const filtersLabel = "Chat options";
  return (
    <Popover open={open} onOpenChange={setOpen}>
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
        aria-label={filtersLabel}
        className="w-72 max-w-[calc(100vw-1rem)] p-3"
        data-testid="chat-filters-popover"
      >
        <ChatOptions onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

const sizeNames = {
  12: "Small",
  14: "Default",
  18: "Large",
  22: "Extra large",
};

function ChatOptions({ onDone }: { onDone: () => void }) {
  const [adjusting, setAdjusting] = useState(false);
  const [size, setSize] = useAtom(streamTextSizeAtom);
  const index = streamTextSizes.indexOf(size);
  const smaller = streamTextSizes[index - 1];
  const larger = streamTextSizes[index + 1];
  // Keep keyboard focus on the button when it reaches a limit.
  function changeSize(next: typeof size | undefined) {
    if (next === undefined || next === size) return;
    setAdjusting(true);
    setSize(next);
  }

  return (
    <>
      <div className="flex min-h-7 items-center justify-between px-1 text-body-sm font-semibold pointer-coarse:min-h-11">
        Chat options
        {adjusting && (
          <Button variant="ghost" tone="primary" size="xs" onClick={onDone}>
            Done
          </Button>
        )}
      </div>
      <fieldset className="min-w-0 px-1">
        <legend className="sr-only">Stream text size</legend>
        <div className="flex items-center justify-between text-body-md font-medium">
          Stream text size
          <Button
            variant="ghost"
            tone="primary"
            size="xs"
            aria-disabled={size === 14}
            onClick={() => changeSize(14)}
          >
            Reset
          </Button>
        </div>
        <div className="mt-1 grid grid-cols-[1fr_2fr_1fr] items-center rounded-md border border-border bg-fill-inset">
          <Button
            variant="ghost"
            aria-label="Decrease stream text size"
            aria-disabled={!smaller}
            onClick={() => changeSize(smaller)}
          >
            <span className="text-body-lg">A−</span>
          </Button>
          <output
            aria-live="polite"
            className="border-x border-border text-center text-body-md"
          >
            {sizeNames[size]}
          </output>
          <Button
            variant="ghost"
            aria-label="Increase stream text size"
            aria-disabled={!larger}
            onClick={() => changeSize(larger)}
          >
            <span className="text-heading-lg">A+</span>
          </Button>
        </div>
      </fieldset>
      {!adjusting && <ChatDisplayOptions />}
    </>
  );
}

function ChatDisplayOptions() {
  const [showLastMessage, setShowLastMessage] = useAtom(
    chatShowLastMessageAtom
  );
  const [showProgressText, setShowProgressText] = useAtom(
    chatShowProgressTextAtom
  );
  const [showBackground, setShowBackground] = useAtom(
    chatShowBackgroundTurnsAtom
  );
  return (
    <div className="mt-3 border-t border-border pt-1">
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
            Read updates as the agent works. Off shows a short summary instead.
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
        <span className="text-body-md font-medium">Show background turns</span>
        <Switch
          checked={showBackground}
          onCheckedChange={setShowBackground}
          aria-label="Show background turns"
        />
      </label>
    </div>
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
