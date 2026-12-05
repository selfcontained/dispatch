import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { toast } from "@/components/ui/toast";

export function useProjectMergeReports() {
  return useQuery({
    queryKey: ["projects", "merge-reports"],
    queryFn: () =>
      api<{ id: string; summary: string; dismissed: boolean }[]>(
        "/api/v1/projects/merge-reports"
      ),
  });
}

export function ProjectMergeNotices() {
  const { data } = useProjectMergeReports();
  const cache = useQueryClient();
  const dismissing = useRef(new Set<string>());
  useEffect(() => {
    for (const report of data ?? []) {
      if (report.dismissed) {
        toast.dismiss(report.id);
        continue;
      }
      if (dismissing.current.has(report.id)) continue;
      toast.info("Projects merged", {
        id: report.id,
        description: report.summary,
        duration: Infinity,
        onDismiss: () => {
          dismissing.current.add(report.id);
          void api(
            "/api/v1/projects/merge-reports/" +
              encodeURIComponent(report.id) +
              "/dismiss",
            { method: "POST" }
          )
            .then(() =>
              cache.invalidateQueries({
                queryKey: ["projects", "merge-reports"],
              })
            )
            .catch(() => toast.error("Couldn’t save dismissal."))
            .finally(() => dismissing.current.delete(report.id));
        },
      });
    }
  }, [data, cache]);
  return null;
}
