// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BLOCK_ATTACHMENTS_MAX } from "@dispatch/shared";
import { api } from "@/lib/api";
import { useSendFeedback, type PreviewNote } from "./feedback";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  api: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function note(number: number, screenshot?: Blob): PreviewNote {
  return {
    id: `note-${number}`,
    number,
    note: `Check ${number}`,
    kind: "point",
    view: 1,
    viewport: { width: 400, height: 300 },
    context: null,
    x: 0.5,
    y: 0.5,
    width: 0,
    height: 0,
    screenshot,
  };
}

function setup() {
  const source = {
    previewId: "prv_fixture0001",
    title: "Shop",
    port: 3000,
    startPath: "/",
  };
  const client = new QueryClient();
  const { result } = renderHook(
    () => useSendFeedback("child", source, vi.fn()),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }
  );
  return result;
}

it("sends only the selected crops, links them to the notes and resumes a partial upload", async () => {
  const result = setup();
  const notes = [
    note(1, new Blob(["first"], { type: "image/png" })),
    note(2),
    note(4, new Blob(["last"], { type: "image/png" })),
  ];
  const request = vi.mocked(api);
  request
    .mockResolvedValueOnce({ file: { id: 11 } })
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce({ file: { id: 12 } })
    .mockResolvedValueOnce({ file: { id: 13 } })
    .mockRejectedValueOnce(new TypeError("lost response"))
    .mockResolvedValueOnce({ delivered: true });

  act(() => result.current.send(notes, ""));
  await waitFor(() => expect(result.current.error?.message).toBe("offline"));
  expect(request).toHaveBeenCalledTimes(2);
  act(() => result.current.send(notes, "Mobile"));
  await waitFor(() =>
    expect(result.current.error?.message).toBe("lost response")
  );
  act(() => result.current.send(notes, "Mobile"));
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(request).toHaveBeenCalledTimes(6);
  const [first, failed, last, metadata, post, retry] = request.mock.calls;
  const file = (call: typeof first) =>
    (call[1]?.body as FormData).get("file") as File;
  expect(file(first).name).toMatch(/-note-1\.png$/);
  expect(file(first).type).toBe("image/png");
  expect(await file(first).text()).toBe("first");
  expect(file(failed).name).toMatch(/-note-4\.png$/);
  expect(await file(last).text()).toBe("last");
  const evidence = JSON.parse(await file(metadata).text());
  expect(evidence.notes).toEqual([
    { ...note(1), screenshotFileId: 11 },
    note(2),
    { ...note(4), screenshotFileId: 12 },
  ]);
  expect(post).toEqual(retry);
  expect(JSON.parse(String(post[1]?.body)).attachments).toMatchObject([
    { type: "file", fileId: 11, caption: "Preview note 1" },
    { type: "file", fileId: 12, caption: "Preview note 4" },
    { type: "file", fileId: 13 },
  ]);
});

it("reserves room for metadata and rejects an oversized batch before uploading", async () => {
  const result = setup();
  const notes = Array.from({ length: BLOCK_ATTACHMENTS_MAX }, (_, i) =>
    note(i + 1, new Blob(["crop"]))
  );
  act(() => result.current.send(notes, ""));
  await waitFor(() =>
    expect(result.current.error?.message).toMatch(/screenshots/)
  );
  expect(api).not.toHaveBeenCalled();
});
