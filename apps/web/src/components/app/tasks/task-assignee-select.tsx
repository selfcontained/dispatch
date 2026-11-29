import { useRef } from "react";
import { Plus, Zap } from "lucide-react";
import type { Agent } from "@/components/app/types";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { TaskAgentChip, UnlistedTaskAgentChip } from "./task-agent";
import { assigneeOptions } from "./task-utils";

const UNASSIGNED = "__unassigned";
const NEW_AGENT = "__new_agent";
const TEMPLATE_PREFIX = "template:";

/**
 * The project's agents, running first, plus Unassigned — and, when the
 * caller can launch one, "New agent…" and the project's templates at the
 * top, so assigning a task to an agent that does not exist yet is the
 * same gesture as picking one.
 */
export function AssigneeSelect({
  value,
  agents,
  projectId,
  onChange,
  onNew,
  templates = [],
  onLaunchTemplate,
  className,
  disabled = false,
}: {
  value: string | null;
  agents: Agent[];
  projectId: string;
  onChange: (agentId: string | null) => void;
  /** Opens the create-agent flow; the created agent becomes the assignee. */
  onNew?: () => void;
  /** The task's project's templates; each launches and assigns. */
  templates?: ReadonlyArray<{ id: string; name: string }>;
  onLaunchTemplate?: (templateId: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const options = assigneeOptions(agents, projectId, value);
  // Without an item of its own, an archived assignee would show as a blank.
  const unlisted =
    value && !options.some((agent) => agent.id === value) ? value : null;
  // Choosing a launch entry opens a dialog or starts an agent; the Select
  // must not pull focus back to its trigger over whatever comes next.
  const launching = useRef(false);
  const canLaunch = Boolean(onNew || (onLaunchTemplate && templates.length));
  return (
    <Select
      disabled={disabled}
      value={value ?? UNASSIGNED}
      onValueChange={(next) => {
        if (next === NEW_AGENT) {
          launching.current = true;
          onNew?.();
          return;
        }
        if (next.startsWith(TEMPLATE_PREFIX)) {
          launching.current = true;
          onLaunchTemplate?.(next.slice(TEMPLATE_PREFIX.length));
          return;
        }
        onChange(next === UNASSIGNED ? null : next);
      }}
    >
      <SelectTrigger
        aria-label="Assignee"
        className={cn(
          "w-full max-w-64 border-transparent bg-surface-hover text-body-sm hover:bg-muted [[data-theme-mode=light]_&]:border-edge",
          "h-auto min-h-9 gap-2 px-2 py-1 [&>span]:min-w-0 [&>span]:flex-1 [&>span]:line-clamp-none [&>svg]:shrink-0",
          className
        )}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        onCloseAutoFocus={(event) => {
          if (!launching.current) return;
          launching.current = false;
          event.preventDefault();
        }}
      >
        {canLaunch && (
          <>
            {onNew && (
              <SelectItem value={NEW_AGENT} data-testid="assignee-new-agent">
                <span className="flex items-center gap-1.5">
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  New agent…
                </span>
              </SelectItem>
            )}
            {onLaunchTemplate && templates.length > 0 && (
              <SelectGroup>
                <SelectLabel className="section-label">
                  Launch from template
                </SelectLabel>
                {templates.map((template) => (
                  <SelectItem
                    key={template.id}
                    value={`${TEMPLATE_PREFIX}${template.id}`}
                    data-testid={`assignee-template-${template.id}`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Zap
                        className="h-3.5 w-3.5 text-muted-foreground"
                        aria-hidden="true"
                      />
                      {template.name}
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            )}
            <SelectSeparator />
          </>
        )}
        <SelectItem value={UNASSIGNED}>
          <span className="text-muted-foreground">Unassigned</span>
        </SelectItem>
        {unlisted && (
          <SelectItem value={unlisted}>
            <UnlistedTaskAgentChip
              agentId={unlisted}
              compact
              className="max-w-full"
            />
          </SelectItem>
        )}
        {options.map((agent) => (
          <SelectItem key={agent.id} value={agent.id}>
            <TaskAgentChip
              agent={agent}
              agents={options}
              compact
              className="max-w-full"
            />
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
