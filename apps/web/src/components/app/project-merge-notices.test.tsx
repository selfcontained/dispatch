// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { toast } from "@/components/ui/toast";
import { api } from "@/lib/api";
import { ProjectMergeNotices } from "./project-merge-notices";

vi.mock("@/components/ui/toast", () => ({
  toast: { info: vi.fn(), dismiss: vi.fn() },
}));
vi.mock("@/lib/api", () => ({ api: vi.fn() }));
afterEach(cleanup);

it("keeps concurrent dismissals closed while the slower request is pending", async () => {
  const reports = ["first", "second"].map((id) => ({
    id,
    summary: id,
    dismissed: false,
  }));
  const second = Promise.withResolvers<void>();
  const endpoint = "/api/v1/projects/merge-reports";
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === endpoint) return reports.map((report) => ({ ...report }));
    if (url === endpoint + "/second/dismiss") {
      await second.promise;
      reports[1].dismissed = true;
    } else if (url === endpoint + "/first/dismiss") {
      reports[0].dismissed = true;
    } else throw new Error("Unexpected URL: " + url);
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectMergeNotices />
    </QueryClientProvider>
  );
  await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(2));
  for (const [, options] of vi.mocked(toast.info).mock.calls) {
    options?.onDismiss?.();
  }
  await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith("first"));
  expect(toast.info).toHaveBeenCalledTimes(2);
  second.resolve();
  await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith("second"));
  expect(toast.info).toHaveBeenCalledTimes(2);
});
