// Project IDs are UUIDs. A sorted list gives each combination one URL, saved
// preference and last-agent key while keeping existing single-project links.
export function projectScopeKey(ids: ReadonlySet<string>): string | null {
  return [...ids].sort().join(",") || null;
}

export function projectIdsForScope(key: string | null): Set<string> {
  return new Set(key?.split(",").filter(Boolean));
}

/** Keep an explicit combination when the destination already belongs to it.
 * All projects and out-of-scope links still follow the destination. */
export function agentProjectQuery(
  scopeKey: string | null,
  projectId: string | null | undefined
) {
  const project =
    projectId && scopeKey && projectIdsForScope(scopeKey).has(projectId)
      ? scopeKey
      : projectId;
  return new URLSearchParams({ project: project ?? "" });
}
