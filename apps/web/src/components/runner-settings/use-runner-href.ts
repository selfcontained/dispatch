import { useSearchParams } from "react-router-dom";

/** Runners settings links: the current search with some params changed. */
export function useRunnerHref(): (
  patch: Record<string, string | null>
) => string {
  const [params] = useSearchParams();
  return (patch) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    const search = next.toString();
    return `/settings/runners${search ? `?${search}` : ""}`;
  };
}
