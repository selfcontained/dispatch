// Project IDs are UUIDs. A sorted list gives each combination one URL, saved
// preference and last-agent key while keeping existing single-project links.
export function projectScopeKey(ids: ReadonlySet<string>): string | null {
  return [...ids].sort().join(",") || null;
}

export function projectIdsForScope(key: string | null): Set<string> {
  return new Set(key?.split(",").filter(Boolean));
}
