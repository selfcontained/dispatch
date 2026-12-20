import { useMemo, useRef, useState, type CSSProperties } from "react";
import { panelFrame } from "@/components/ui/card";
import { projectScopeKey } from "@/lib/project-scope";
import { cn } from "@/lib/utils";
import { matchPath, useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Layers, Plus, Settings, Pencil } from "lucide-react";
import {
  useProjectSelection,
  useProjects,
  type Project,
} from "@/hooks/use-projects";
import { agentListQuery } from "@/hooks/use-agents";
import type { Agent } from "./types";
import {
  agentScopeProjectId,
  cachedAgentLineage,
  projectScopeByAgentId,
} from "@/lib/agent-lineage";
import { TurnGlyph } from "./chat/turn/activity-block";
import { ProjectIcon } from "./project-location";
import { ProjectEditor } from "./project-editor";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxItem,
  ComboboxTrigger,
  searchRank,
} from "@/components/ui/combobox";
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AsyncBoundary } from "@/components/ui/async-boundary";
import { EmptyState } from "@/components/ui/empty-state";

type ProjectAgentSummary = { agents: number; working: number };
const ALL = "";
/** The All row's picker value: no project id can take it. */
const ALL_ROW = "__all__";

/**
 * Per project (and "" for all): the sidebar cards listed under it, and how
 * many of its agents, sub agents included, are mid-turn right now.
 */
export function projectAgentSummaries(
  agents: readonly Pick<
    Agent,
    "id" | "parentAgentId" | "projectId" | "currentTurn"
  >[]
): Map<string, ProjectAgentSummary> {
  const scope = projectScopeByAgentId(agents);
  const summaries = new Map<string, ProjectAgentSummary>();
  const bump = (
    agent: (typeof agents)[number],
    key: keyof ProjectAgentSummary
  ) => {
    for (const id of [ALL, scope.get(agent.id) ?? null]) {
      if (id === null) continue;
      const summary = summaries.get(id) ?? { agents: 0, working: 0 };
      summary[key] += 1;
      summaries.set(id, summary);
    }
  };
  for (const agent of cachedAgentLineage(agents).topLevel)
    bump(agent, "agents");
  for (const agent of agents) if (agent.currentTurn) bump(agent, "working");
  return summaries;
}

/** The right edge of a row: the turn glyph while any agent works, then the count. */
function AgentSummary({ summary }: { summary?: ProjectAgentSummary }) {
  if (!summary?.agents && !summary?.working) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 pr-2 text-body-sm tabular-nums text-muted-foreground">
      {summary.working > 0 && (
        <TurnGlyph
          summary={{ done: false, failed: false, interrupted: false }}
        />
      )}
      {summary.agents}
    </span>
  );
}

/** A project's color, kept quiet: its initial when it has no logo. */
function ProjectMark({ project }: { project: Project }) {
  return (
    <ProjectIcon
      project={project}
      className="h-4 w-4"
      fallback={
        <span style={{ color: project.color }}>
          {project.name.slice(0, 1).toUpperCase()}
        </span>
      }
    />
  );
}

/** The highlight and the check take the row's project color. */
const projectRow =
  "gap-2 data-[selected=true]:bg-[color-mix(in_srgb,var(--project-color)_16%,transparent)] [&>svg:first-child]:text-[var(--project-color)]";

/** A faint wash of the chosen project's color from the trigger's left edge. */
function projectWash(color: string): CSSProperties {
  return {
    backgroundImage: `linear-gradient(90deg, color-mix(in srgb, ${color} 14%, transparent), transparent 75%)`,
  };
}

function summaryLabel(name: string, summary?: ProjectAgentSummary) {
  const parts = [name];
  if (summary?.agents)
    parts.push(`${summary.agents} agent${summary.agents === 1 ? "" : "s"}`);
  if (summary?.working) parts.push(`${summary.working} working`);
  return parts.join(", ");
}

/**
 * Sections whose content is per project (Tasks) pass `allowAll={false}`:
 * "All projects" is not a view there, so the menu omits it and an empty
 * scope reads as a prompt rather than a selection.
 */
export function ProjectSwitcher({ allowAll = true }: { allowAll?: boolean }) {
  const { project, projects, projectIds: selected } = useProjectSelection();
  const canCombine = allowAll && projects.length > 1;
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const trigger = useRef<HTMLButtonElement>(null);
  const projectsQuery = useProjects();
  // App keeps the agent list live; this only reads it.
  const { data: agents } = useQuery<Agent[]>({
    ...agentListQuery,
    enabled: false,
  });
  const summaries = useMemo(
    () => projectAgentSummaries(agents ?? []),
    [agents]
  );
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  // Each project row also owns a checkbox. Let React order the entire row
  // so clearing search restores the original order, including All projects.
  const matches = search.trim()
    ? projects
        .map((project) => ({ project, rank: searchRank(project.name, search) }))
        .filter(({ rank }) => rank > 0)
        .sort((a, b) => b.rank - a.rank)
        .map(({ project }) => project)
    : projects;
  const [manage, setManage] = useState(false);
  const [edit, setEdit] = useState<Project | "new" | null>(null);
  const select = (ids: ReadonlySet<string>) => {
    // A retained, in-scope URL is incidental to this scope choice. Do not
    // overwrite the target scope's last explicit agent selection with it.
    const navigationOptions = {
      state: { dispatchProjectSwitch: true },
      // A second quick checkbox tap must read the first tap's selection.
      flushSync: true,
    };
    const query = new URLSearchParams(location.search);
    query.set("project", projectScopeKey(ids) ?? "");
    // A project choice is an explicit scope change, not a task deep link.
    if (location.pathname === "/tasks") query.delete("task");
    // Likewise an open agent outside the new scope is deselected in the same
    // navigation, so its chat never renders under the other project.
    const agentId = matchPath("/agents/:agentId/*", location.pathname)?.params
      .agentId;
    const agents = queryClient.getQueryData<Agent[]>(["agents"]) ?? [];
    const agent = agents.find((a) => a.id === agentId);
    if (
      agentId &&
      ids.size &&
      (!agent || !ids.has(agentScopeProjectId(agent, agents) ?? ""))
    ) {
      for (const key of ["thread", "file", "line"]) query.delete(key);
      navigate(
        { pathname: "/agents", search: query.toString() },
        navigationOptions
      );
      return;
    }
    navigate(
      {
        pathname: location.pathname,
        search: query.toString(),
        hash: location.hash,
      },
      navigationOptions
    );
  };
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    select(next);
  };
  return (
    <>
      <Combobox
        open={open}
        onOpenChange={setOpen}
        search={search}
        onSearchChange={setSearch}
      >
        <ComboboxTrigger asChild>
          <Button
            ref={trigger}
            size="sm"
            className="w-full min-w-0 justify-between text-muted-foreground hover:text-foreground"
            aria-label="Filter by project"
            style={project ? projectWash(project.color) : undefined}
          >
            <span className="flex min-w-0 items-center gap-2">
              {project ? (
                <ProjectMark project={project} />
              ) : (
                <Layers className="h-4 w-4 shrink-0" />
              )}
              <span className="truncate">
                {allowAll && selected.size > 1
                  ? `${selected.size} projects`
                  : (project?.name ??
                    (allowAll ? "All projects" : "Choose a project"))}
              </span>
            </span>
            <ChevronDown
              className={cn(
                "text-muted-foreground transition-transform",
                open && "rotate-180"
              )}
            />
          </Button>
        </ComboboxTrigger>
        <ComboboxContent
          label="Find a project"
          shouldFilter={false}
          placeholder="Find a project…"
          emptyMessage="No projects match."
          value={
            project?.id ?? (allowAll && !selected.size ? ALL_ROW : undefined)
          }
          side="bottom"
          avoidCollisions={false}
          className="w-[var(--radix-popover-trigger-width)] min-w-[min(18rem,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)]"
          footer={
            <div className="shrink-0 border-t border-border-subtle p-1">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full justify-start gap-2 text-body-sm font-normal text-foreground"
                onClick={() => {
                  setSearch("");
                  setOpen(false);
                  setManage(true);
                }}
              >
                <Settings />
                Manage projects
              </Button>
            </div>
          }
        >
          {allowAll && searchRank("All projects", search) > 0 && (
            <ComboboxItem
              value={ALL_ROW}
              aria-label={summaryLabel("All projects", summaries.get(ALL))}
              selected={!selected.size}
              onSelect={() => select(new Set())}
              className={cn(
                "gap-2",
                canCombine &&
                  "pr-0 [&>svg:first-child]:order-last [&>svg:first-child]:w-9 pointer-coarse:[&>svg:first-child]:w-11"
              )}
            >
              <Layers className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">All projects</span>
              <AgentSummary summary={summaries.get(ALL)} />
            </ComboboxItem>
          )}
          {matches.map((p) => (
            <div key={p.id} className="flex items-center">
              <ComboboxItem
                value={p.id}
                aria-label={summaryLabel(p.name, summaries.get(p.id))}
                selected={allowAll ? selected.has(p.id) : project?.id === p.id}
                onSelect={() => select(new Set([p.id]))}
                className={cn(
                  projectRow,
                  "min-w-0 flex-1",
                  canCombine && "[&>svg:first-child]:hidden"
                )}
                style={{ "--project-color": p.color } as CSSProperties}
              >
                <ProjectMark project={p} />
                <span
                  className="min-w-0 flex-1 truncate"
                  title={p.repoRoot ?? undefined}
                >
                  {p.name}
                </span>
                <AgentSummary summary={summaries.get(p.id)} />
              </ComboboxItem>
              {canCombine && (
                <label className="flex w-9 shrink-0 cursor-pointer justify-center self-stretch items-center pointer-coarse:w-11">
                  <Checkbox
                    aria-label={`Include ${p.name}`}
                    checked={selected.has(p.id)}
                    onCheckedChange={() => toggle(p.id)}
                    onKeyDown={(event) => event.stopPropagation()}
                    className="size-4 cursor-pointer pointer-coarse:size-5"
                  />
                </label>
              )}
            </div>
          ))}
        </ComboboxContent>
      </Combobox>
      <Dialog open={manage && !edit} onOpenChange={setManage}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!edit) trigger.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Projects</DialogTitle>
            <DialogDescription>
              Give each folder a name, icon, and color.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-2">
            <AsyncBoundary
              query={projectsQuery}
              thing="projects"
              isEmpty={() => !projects.length}
              empty={
                <EmptyState
                  title="No projects yet."
                  description="Folder launches always remain available."
                />
              }
            >
              {() => (
                <>
                  {projects.map((p) => (
                    <div
                      key={p.id}
                      className={cn(panelFrame, "flex items-center gap-3 p-3")}
                    >
                      <ProjectIcon project={p} />
                      <span
                        aria-hidden
                        className="h-6 w-1 shrink-0 rounded-sm"
                        style={{ background: p.color }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-body-md font-medium">
                          {p.name}
                        </div>
                        <div className="truncate text-body-sm text-muted-foreground">
                          {p.repoRoot}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        aria-label={`Edit ${p.name}`}
                        onClick={() => setEdit(p)}
                      >
                        <Pencil />
                        Edit
                      </Button>
                    </div>
                  ))}
                </>
              )}
            </AsyncBoundary>
          </DialogBody>
          <DialogFooter>
            <DialogCancel>Done</DialogCancel>
            <Button variant="primary" onClick={() => setEdit("new")}>
              <Plus />
              New project
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {edit && (
        <ProjectEditor
          project={edit === "new" ? undefined : edit}
          onClose={() => setEdit(null)}
          onSaved={() => setEdit(null)}
        />
      )}
    </>
  );
}
