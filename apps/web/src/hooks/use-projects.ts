import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useAtomValue, useSetAtom } from "jotai";
import {
  useLocation,
  useNavigate,
  matchPath,
  type NavigateOptions,
  type Location,
  type To,
} from "react-router-dom";
import { projectIdsForScope, projectScopeKey } from "@/lib/project-scope";
import { api } from "@/lib/api";
import { agentScopeProjectId } from "@/lib/agent-lineage";
import { selectedProjectIdAtom } from "@/lib/store";
import type { Agent } from "@/components/app/types";
import type { ProjectRecord } from "../../../server/src/projects/store";
export type Project = ProjectRecord;
export function useProjects() {
  return useQuery<Project[]>({
    queryKey: ["projects"],
    queryFn: () => api("/api/v1/projects"),
    staleTime: 60_000,
    gcTime: 30 * 60_000,
  });
}
export function useProjectScope() {
  const location = useLocation();
  const savedId = useAtomValue(selectedProjectIdAtom);
  const { data: projects = [], isSuccess, isFetching } = useProjects();
  const key = scopeForLocation(location, savedId);
  const scope = useMemo(() => {
    const projectIds = projectIdsForScope(key);
    // Only prune missing projects after a successful, settled request.
    if (projectIds.size && isSuccess && !isFetching) {
      const live = new Set(projects.map((p) => p.id));
      for (const id of projectIds) if (!live.has(id)) projectIds.delete(id);
    }
    const scopeKey = projectScopeKey(projectIds);
    // Tasks and launch forms need exactly one project.
    const projectId = projectIds.size === 1 ? scopeKey : null;
    return {
      scopeKey,
      projectIds,
      projectId,
      project: projectId ? projects.find((p) => p.id === projectId) : undefined,
    };
  }, [key, projects, isSuccess, isFetching]);
  return {
    ...scope,
    projects,
    // An unscoped direct session link does not constrain the selected session.
    selectionScopeKey:
      matchPath("/agents/:agentId/*", location.pathname) &&
      !new URLSearchParams(location.search).has("project")
        ? null
        : scope.scopeKey,
  };
}

function scopeForLocation(location: Location, savedId: string | null) {
  const explicitId = new URLSearchParams(location.search).get("project");
  if (explicitId !== null) return explicitId || null;
  // Preserve the original All projects view when returning to a bare history
  // entry, without adding a query parameter to every default dashboard URL.
  return location.state?.dispatchProjectScope === "all" ? null : savedId;
}

function isProjectDashboard(pathname: string) {
  return (
    /^\/(agents|tasks|automations)(\/|$)/.test(pathname) &&
    !/^\/automations\/brains(\/|$)/.test(pathname)
  );
}

/** One synchronization owner, mounted with the sidebar project switcher. */
export function useProjectSelection() {
  const scope = useProjectScope();
  const { scopeKey } = scope;
  const location = useLocation();
  const navigate = useNavigate();
  const saveId = useSetAtom(selectedProjectIdAtom);

  useEffect(() => {
    saveId(scopeKey);
    // Materialize the fallback in this history entry. An empty parameter
    // means All projects, so back/forward cannot restore a newer preference
    // in place of the choice originally shown on this page.
    if (!isProjectDashboard(location.pathname)) return;
    const query = new URLSearchParams(location.search);
    // A direct session link is independent of the sidebar filter. Keep it
    // unscoped so persisting the filter cannot restrict the linked session.
    if (
      !query.has("project") &&
      matchPath("/agents/:agentId/*", location.pathname)
    )
      return;
    if (!query.has("project") && scopeKey === null) {
      if (location.state?.dispatchProjectScope !== "all") {
        navigate(location, {
          replace: true,
          state: { ...location.state, dispatchProjectScope: "all" },
        });
      }
      return;
    }
    if (query.get("project") === (scopeKey ?? "")) return;
    query.set("project", scopeKey ?? "");
    navigate(
      { ...location, search: `?${query}` },
      { replace: true, state: location.state }
    );
  }, [scopeKey, location, navigate, saveId]);

  return scope;
}
/**
 * Once per navigation to an agent, follow it into the sidebar: an unscoped
 * link (toast, notification, Slack, `?block=`) to an agent the current
 * project hides switches the sidebar to that agent's project, or to All
 * projects when it has none or its project is gone. A later manual choice
 * sticks because the same agent is never followed twice in a row.
 */
export function useFollowRouteAgentProject(
  routeAgentId: string | null,
  agents: Agent[],
  agentsLoaded: boolean
) {
  const location = useLocation();
  const { projectIds, projects } = useProjectScope();
  const { isSuccess, isFetching } = useProjects();
  const saveId = useSetAtom(selectedProjectIdAtom);
  const followed = useRef<string | null>(null);
  const explicit = new URLSearchParams(location.search).has("project");
  const agent = agents.find((a) => a.id === routeAgentId);

  useEffect(() => {
    if (!routeAgentId) {
      followed.current = null;
      return;
    }
    // An explicit project query is its own scope choice; leave it alone.
    if (followed.current === routeAgentId || explicit) return;
    if (!agentsLoaded || !agent || !isSuccess || isFetching) return;
    followed.current = routeAgentId;
    // A child follows its parent's card, not a stale row of its own.
    const agentProjectId = agentScopeProjectId(agent, agents);
    if (!projectIds.size || projectIds.has(agentProjectId ?? "")) return;
    saveId(
      agentProjectId && projects.some((p) => p.id === agentProjectId)
        ? agentProjectId
        : null
    );
  }, [
    agents,
    routeAgentId,
    agent,
    agentsLoaded,
    explicit,
    isSuccess,
    isFetching,
    projectIds,
    projects,
    saveId,
  ]);
}
/** Preserve the project scope across navigation within the dashboard. */
export function useProjectNavigate() {
  const navigate = useNavigate();
  const location = useLocation();
  const savedId = useAtomValue(selectedProjectIdAtom);
  const id = scopeForLocation(location, savedId);
  return useCallback(
    (to: To, options?: NavigateOptions) => {
      const url =
        typeof to === "string" ? new URL(to, window.location.origin) : null;
      const pathname =
        url?.pathname ?? (typeof to === "string" ? "" : to.pathname);
      if (pathname && !isProjectDashboard(pathname))
        return navigate(to, options);
      const query = new URLSearchParams(
        url?.search ?? (typeof to === "string" ? "" : to.search) ?? ""
      );
      const currentSession = matchPath("/agents/:agentId/*", location.pathname);
      const targetSession =
        pathname && matchPath("/agents/:agentId/*", pathname);
      const withinUnscopedSession =
        currentSession &&
        targetSession &&
        currentSession.params.agentId === targetSession.params.agentId &&
        !new URLSearchParams(location.search).has("project");
      if (!query.has("project") && id && !withinUnscopedSession)
        query.set("project", id);
      if (!query.size) return navigate(to, options);
      return navigate(
        typeof to === "string"
          ? `${url!.pathname}?${query}${url!.hash}`
          : { ...to, search: `?${query}` },
        options
      );
    },
    [navigate, id, location.pathname, location.search]
  );
}
export function useProjectActions() {
  const qc = useQueryClient();
  const invalidate = () =>
    Promise.all(
      ["projects", "launch-targets", "agents", "templates", "jobs"].map((key) =>
        qc.invalidateQueries({ queryKey: [key] })
      )
    );
  return useMutation({
    mutationFn: ({
      id,
      remove,
      ...input
    }: {
      id?: string;
      remove?: boolean;
      name?: string;
      repoRoot?: string;
      color?: string;
      iconOverride?: string | null;
    }) =>
      api(`/api/v1/projects${id ? `/${id}` : ""}`, {
        method: remove ? "DELETE" : id ? "PATCH" : "POST",
        body: remove ? undefined : JSON.stringify(input),
      }),
    onSuccess: invalidate,
  });
}
