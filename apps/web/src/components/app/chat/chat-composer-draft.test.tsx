// @vitest-environment jsdom
vi.mock(
  "@/components/app/chat/composer-input",
  () => import("@/test-utils/composer-input")
);
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatComposer } from "@/components/app/chat/chat-composer";
import {
  CHAT_DRAFT_MAX_BYTES,
  type ChatComposerDraft,
  EMPTY_CHAT_DRAFT,
} from "@/lib/chat-draft";
import {
  CHAT_DRAFT_STORAGE_PREFIX,
  chatDraftAtomFamily,
  CHAT_PENDING_DRAFT_STORAGE_PREFIX,
  chatPendingDraftsAtomFamily,
} from "@/lib/store";

const usedAgentIds = new Set<string>();

afterEach(() => {
  window.dispatchEvent(new Event("pageshow"));
  cleanup();
  // The family caches an atom's first read, so every test gets its own
  // agent id and drops the atom afterwards.
  for (const id of usedAgentIds) {
    chatDraftAtomFamily.remove(id);
    chatPendingDraftsAtomFamily.remove(id);
  }
  usedAgentIds.clear();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", {
    value: vi.fn(() => "blob:preview"),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    value: vi.fn(),
    configurable: true,
    writable: true,
  });
});

function storageKey(agentId: string): string {
  return `${CHAT_DRAFT_STORAGE_PREFIX}${agentId}`;
}

function seed(agentId: string, draft: Partial<ChatComposerDraft>): void {
  usedAgentIds.add(agentId);
  window.localStorage.setItem(
    storageKey(agentId),
    JSON.stringify({ ...EMPTY_CHAT_DRAFT, ...draft })
  );
}

function stored(agentId: string): ChatComposerDraft {
  return JSON.parse(
    window.localStorage.getItem(storageKey(agentId)) ?? "null"
  ) as ChatComposerDraft;
}

function renderComposer(
  agentId: string,
  props: Partial<Parameters<typeof ChatComposer>[0]> = {}
) {
  usedAgentIds.add(agentId);
  const onSend = vi.fn(
    async (_text: string, _attachments: unknown[]) => undefined
  );
  const uploadFile = vi.fn(async (file: File) => ({ id: file.name.length }));
  const view = render(
    <ChatComposer
      agentId={agentId}
      onSend={onSend}
      uploadFile={uploadFile}
      disabledReason={null}
      {...props}
    />
  );
  const input = screen.getByTestId(
    "chat-composer-input"
  ) as HTMLTextAreaElement;
  return { ...view, onSend, uploadFile, input };
}

function pasteText(target: HTMLElement, text: string): boolean {
  return fireEvent.paste(target, {
    clipboardData: { items: [], getData: () => text },
  });
}

function pasteFiles(target: HTMLElement, files: File[]): boolean {
  return fireEvent.paste(target, {
    clipboardData: {
      items: files.map((file) => ({ kind: "file", getAsFile: () => file })),
      getData: () => "",
    },
  });
}

function sendButton(): HTMLButtonElement {
  return screen.getByTestId("chat-composer-send") as HTMLButtonElement;
}

/** What another tab writing the draft looks like from here. */
function otherTabWrites(agentId: string, draft: ChatComposerDraft): void {
  const value = JSON.stringify(draft);
  window.localStorage.setItem(storageKey(agentId), value);
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey(agentId),
        newValue: value,
        storageArea: window.localStorage,
      })
    );
  });
}

function chipNames(): string[] {
  return [
    ...screen.queryAllByTestId("chat-attachment-chip-placeholder"),
    ...screen.queryAllByTestId("chat-attachment-chip-pasted"),
    ...screen.queryAllByTestId("context-file-item"),
  ].map((chip) => chip.getAttribute("title") ?? chip.textContent ?? "");
}

describe("ChatComposer draft persistence", () => {
  it("restores a failed send after beforeunload when navigation never happens", async () => {
    let reject!: (error: Error) => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((_resolve, rej) => {
          reject = rej;
        })
    );
    seed("agt_cancelled_navigation", { text: "do not lose this" });
    const { input } = renderComposer("agt_cancelled_navigation", { onSend });
    fireEvent.keyDown(input, { key: "Enter" });
    window.dispatchEvent(new Event("beforeunload"));
    await act(async () => {
      reject(new Error("Connection failed"));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(input.value).toBe("do not lose this");
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "Connection failed"
    );
    expect(
      JSON.parse(
        window.localStorage.getItem(
          CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_cancelled_navigation"
        )!
      )
    ).toEqual({});
  });

  it("removes a certainly accepted post even if the document is closing", async () => {
    let resolve!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        })
    );
    seed("agt_closing_success", { text: "accepted" });
    const { input } = renderComposer("agt_closing_success", { onSend });
    fireEvent.keyDown(input, { key: "Enter" });
    window.dispatchEvent(new Event("pagehide"));
    await act(async () => resolve());
    expect(
      JSON.parse(
        window.localStorage.getItem(
          CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_closing_success"
        )!
      )
    ).toEqual({});
  });

  it("persists a pending recovery copy before clearing and removes it on success", async () => {
    let resolve!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        })
    );
    seed("agt_pending", { text: "important", links: ["https://example.com"] });
    const { input } = renderComposer("agt_pending", { onSend });
    fireEvent.keyDown(input, { key: "Enter" });
    const pending = JSON.parse(
      window.localStorage.getItem(
        CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_pending"
      )!
    );
    expect(Object.values(pending)).toEqual([
      { text: "important", links: ["https://example.com"], files: [] },
    ]);
    expect(input.value).toBe("");
    expect(stored("agt_pending")).toEqual(EMPTY_CHAT_DRAFT);
    await act(async () => resolve());
    expect(
      JSON.parse(
        window.localStorage.getItem(
          CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_pending"
        )!
      )
    ).toEqual({});
  });

  it("does not recover an active post when the composer remounts", async () => {
    let resolve!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        })
    );
    seed("agt_active", { text: "sending" });
    const view = renderComposer("agt_active", { onSend });
    fireEvent.keyDown(view.input, { key: "Enter" });
    view.unmount();
    const next = renderComposer("agt_active");
    expect(next.input.value).toBe("");
    expect(screen.queryByTestId("chat-composer-error")).toBeNull();
    await act(async () => resolve());
    expect(next.input.value).toBe("");
  });

  it("recovers an interrupted post alongside the next draft with an uncertainty notice", async () => {
    const pending = {
      text: "pending message",
      links: ["https://example.com"],
      files: [{ name: "shot.png", size: 3, mime: "image/png" }],
    };
    seed("agt_recover", { text: "next draft" });
    window.localStorage.setItem(
      CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_recover",
      JSON.stringify({ orphan: pending })
    );
    const view = renderComposer("agt_recover");
    const { input } = view;
    await waitFor(() =>
      expect(input.value).toBe("pending message\n\nnext draft")
    );
    expect(stored("agt_recover").files).toEqual(pending.files);
    expect(stored("agt_recover").links).toEqual(pending.links);
    expect(screen.getByTestId("chat-attachment-chip-placeholder")).toBeTruthy();
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "may not have been sent"
    );
    expect(
      JSON.parse(
        window.localStorage.getItem(
          CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_recover"
        )!
      )
    ).toEqual({ orphan: null });
    view.unmount();
    const next = renderComposer("agt_recover");
    expect(next.input.value).toBe("pending message\n\nnext draft");
    expect(screen.getByTestId("chat-composer-error").textContent).toContain(
      "may not have been sent"
    );
    fireEvent.change(next.input, { target: { value: "checked the stream" } });
    expect(screen.queryByTestId("chat-composer-error")).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(
          CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_recover"
        )!
      )
    ).toEqual({});
  });

  it("merges delayed recovery into the latest local edits", async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
    const release: (() => void)[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          name: string,
          _options: unknown,
          callback: (lock: object) => void
        ) =>
          name.startsWith("dispatch:chatRecovery:")
            ? Promise.resolve(callback({}))
            : new Promise<void>((resolve) =>
                release.push(() => {
                  callback({});
                  resolve();
                })
              ),
      },
    });
    try {
      seed("agt_delayed_recovery", { text: "before editing" });
      localStorage.setItem(
        CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_delayed_recovery",
        JSON.stringify({ orphan: { ...EMPTY_CHAT_DRAFT, text: "interrupted" } })
      );
      const { input } = renderComposer("agt_delayed_recovery");
      fireEvent.change(input, { target: { value: "latest local edits" } });
      await act(async () => release.shift()!());
      expect(input.value).toBe("interrupted\n\nlatest local edits");
    } finally {
      await act(async () => release.splice(0).forEach((run) => run()));
      if (previous) Object.defineProperty(navigator, "locks", previous);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("does not import unrelated posts when retiring a stale recovery ID", async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
    let blocked = true;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          name: string,
          _options: unknown,
          callback: (lock: object | null) => unknown
        ) =>
          Promise.resolve(
            callback(
              name.startsWith("dispatch:chatRecovery:") || !blocked ? {} : null
            )
          ),
      },
    });
    try {
      seed("agt_stale_recovery", { text: "my draft" });
      const key = CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_stale_recovery";
      localStorage.setItem(
        key,
        JSON.stringify({ x: { ...EMPTY_CHAT_DRAFT, text: "old post" } })
      );
      const { input } = renderComposer("agt_stale_recovery");
      await act(async () => {});
      blocked = false;
      localStorage.setItem(
        key,
        JSON.stringify({ y: { ...EMPTY_CHAT_DRAFT, text: "peer post" } })
      );
      await act(async () =>
        fireEvent.change(input, { target: { value: "still my draft" } })
      );
      expect(input.value).toBe("still my draft");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
        y: { ...EMPTY_CHAT_DRAFT, text: "peer post" },
      });
    } finally {
      if (previous) Object.defineProperty(navigator, "locks", previous);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("recovers an orphan on mount even when an earlier post is still active", async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
    let queue = Promise.resolve<unknown>(undefined);
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (
          name: string,
          _options: unknown,
          callback: (lock: object | null) => unknown
        ) => {
          if (name.startsWith("dispatch:chatRecovery:")) {
            const result = queue.then(() => callback({}));
            queue = result;
            return result;
          }
          return Promise.resolve(callback(name.endsWith(":x") ? null : {}));
        },
      },
    });
    try {
      seed("agt_active_and_orphan", { text: "D" });
      const key = CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_active_and_orphan";
      localStorage.setItem(
        key,
        JSON.stringify({
          x: { ...EMPTY_CHAT_DRAFT, text: "X" },
          y: { ...EMPTY_CHAT_DRAFT, text: "Y" },
        })
      );
      const { input } = renderComposer("agt_active_and_orphan");
      await act(async () => {});
      expect(input.value).toBe("Y\n\nD");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
        x: { ...EMPTY_CHAT_DRAFT, text: "X" },
        y: null,
      });
    } finally {
      if (previous) Object.defineProperty(navigator, "locks", previous);
      else Reflect.deleteProperty(navigator, "locks");
    }
  });

  it("keeps recovered text durable and avoids repeated prepends when storage refuses recovery", async () => {
    seed("agt_recovery_quota", { text: "X\n\nD" });
    const key = CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_recovery_quota";
    const pending = { y: { ...EMPTY_CHAT_DRAFT, text: "Y" } };
    localStorage.setItem(key, JSON.stringify(pending));
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value
    ) {
      if (key === storageKey("agt_recovery_quota"))
        throw new DOMException("quota", "QuotaExceededError");
      original.call(this, key, value);
    });
    const { input } = renderComposer("agt_recovery_quota");
    await act(async () => {});
    expect(input.value).toBe("X\n\nD");
    fireEvent.change(input, { target: { value: "X\n\nD plus new typing" } });
    await act(async () => {});
    expect(input.value).toBe("X\n\nD plus new typing");
    expect(stored("agt_recovery_quota").text).toBe("X\n\nD");
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(pending);
  });

  it("keeps a live large paste when another tab writes an orphan", async () => {
    const body = "x".repeat(CHAT_DRAFT_MAX_BYTES + 10);
    const { input, uploadFile } = renderComposer("agt_live_recovery");
    fireEvent.change(input, { target: { value: "next draft" } });
    pasteText(input, body);
    expect(stored("agt_live_recovery").files[0].pasted).toBeNull();
    const key = CHAT_PENDING_DRAFT_STORAGE_PREFIX + "agt_live_recovery";
    const newValue = JSON.stringify({
      orphan: { ...EMPTY_CHAT_DRAFT, text: "interrupted" },
    });
    window.localStorage.setItem(key, newValue);
    act(() =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          newValue,
          storageArea: window.localStorage,
        })
      )
    );
    await act(async () => {});
    expect(input.value).toBe("next draft");
    expect(screen.getByTestId("chat-attachment-chip-pasted")).toBeTruthy();
    expect(screen.queryByTestId("chat-attachment-chip-placeholder")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(uploadFile).toHaveBeenCalledOnce());
    expect(uploadFile.mock.calls[0][0].size).toBe(body.length);
  });

  it("drops the sent files from the stored draft in the same write that clears the rest", async () => {
    const { onSend, input } = renderComposer("agt_sent");
    pasteFiles(input, [new File(["png"], "image.png", { type: "" })]);
    pasteText(input, "https://example.com/x");
    fireEvent.change(input, { target: { value: "go" } });
    expect(stored("agt_sent").files).toEqual([
      { name: "image.png", size: 3, mime: "" },
    ]);

    const setItem = vi.spyOn(Storage.prototype, "setItem");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input.value).toBe(""));
    expect(chipNames()).toEqual([]);
    expect(stored("agt_sent")).toEqual(EMPTY_CHAT_DRAFT);
    // No write after the send ever listed the file again: a draft that did
    // — even briefly — is what another tab or a remount would restore.
    const writes = setItem.mock.calls
      .filter(([key]) => key === storageKey("agt_sent"))
      .map(([, value]) => JSON.parse(value as string) as ChatComposerDraft);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((draft) => draft.files.length === 0)).toBe(true);
  });

  it("stays put after sending a file: one write clears it and no chip comes back", async () => {
    // The regression: with local file state mirrored into the draft by
    // effects, a send left the two disagreeing for a render and the chip
    // flickered back (and typing then cleared it). Now the draft is the
    // only source of what is attached, so the send is one write and the
    // chips after it are whatever that write says — nothing.
    const { onSend, input } = renderComposer("agt_stable");
    pasteFiles(input, [new File(["png"], "shot.png", { type: "image/png" })]);
    fireEvent.change(input, { target: { value: "look" } });
    expect(screen.getByTestId("context-file-item")).toBeTruthy();

    const setItem = vi.spyOn(Storage.prototype, "setItem");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input.value).toBe(""));
    const writes = () =>
      setItem.mock.calls.filter(([key]) => key === storageKey("agt_stable"));
    expect(writes()).toHaveLength(1);
    expect(stored("agt_stable")).toEqual(EMPTY_CHAT_DRAFT);
    expect(chipNames()).toEqual([]);
    expect(screen.queryByTestId("chat-composer-attachments")).toBeNull();

    // Further renders — typing, a tick — change nothing about the chips,
    // and typing is a write about the text alone.
    fireEvent.change(input, { target: { value: "next" } });
    await act(async () => {});
    expect(chipNames()).toEqual([]);
    expect(writes()).toHaveLength(2);
    expect(stored("agt_stable")).toEqual({ ...EMPTY_CHAT_DRAFT, text: "next" });
    // The image's object URL went with its chip, once.
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("does not import or echo another tab’s draft", () => {
    renderComposer("agt_echo");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    otherTabWrites("agt_echo", {
      text: "typed over there",
      links: [],
      files: [{ name: "shot.png", size: 3, mime: "image/png" }],
    });
    expect(chipNames()).toEqual([]);
    // ...and that is all: the only write to this key was the other tab's.
    // An echo would land on the other tab as a `storage` event carrying
    // this tab's stale copy, clobbering whatever it typed since.
    expect(
      setItem.mock.calls.filter(([key]) => key === storageKey("agt_echo"))
    ).toHaveLength(1);
  });

  it("persists the text and links as they are added", () => {
    const { input } = renderComposer("agt_persist");
    fireEvent.change(input, { target: { value: "half a thought" } });
    expect(stored("agt_persist").text).toBe("half a thought");

    pasteText(input, "https://example.com/spec");
    expect(stored("agt_persist").links).toEqual(["https://example.com/spec"]);
    expect(stored("agt_persist")).toEqual({
      text: "half a thought",
      links: ["https://example.com/spec"],
      files: [],
    });
  });

  it("restores the text and link chips on mount", () => {
    seed("agt_restore", {
      text: "still here",
      links: ["https://example.com/a"],
    });
    const { input } = renderComposer("agt_restore");
    expect(input.value).toBe("still here");
    expect(screen.getByTestId("context-link-item").getAttribute("title")).toBe(
      "https://example.com/a"
    );
    expect(sendButton().disabled).toBe(false);
  });

  it("restores a legacy draft that carried pinIds, ignoring them", async () => {
    // Drafts written before the pin picker was dropped: the field must not
    // fail validation, bring back a chip, be sent, or be written back.
    usedAgentIds.add("agt_legacy");
    window.localStorage.setItem(
      storageKey("agt_legacy"),
      JSON.stringify({
        text: "from before",
        links: ["https://example.com/a"],
        pinIds: ["pin-1", "pin-gone"],
        files: [],
      })
    );
    const { input, onSend } = renderComposer("agt_legacy");
    expect(input.value).toBe("from before");
    expect(screen.getByTestId("context-link-item")).toBeTruthy();
    expect(screen.queryByTestId("chat-attachment-chip-pin")).toBeNull();

    fireEvent.change(input, { target: { value: "from before, edited" } });
    expect(stored("agt_legacy")).toEqual({
      text: "from before, edited",
      links: ["https://example.com/a"],
      files: [],
    });

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith("from before, edited", [
      { type: "link", url: "https://example.com/a" },
    ]);
  });

  it("keeps drafts apart per agent", () => {
    seed("agt_one", { text: "for one" });
    seed("agt_two", { text: "for two" });
    const first = renderComposer("agt_one");
    expect(first.input.value).toBe("for one");
    first.unmount();
    const second = renderComposer("agt_two");
    expect(second.input.value).toBe("for two");
  });

  it("brings a pasted-text chip back whole, with its undo", () => {
    const long = Array(90).fill("line").join("\n");
    seed("agt_pasted", {
      files: [
        {
          name: "pasted.txt",
          size: long.length,
          mime: "text/plain",
          pasted: long,
        },
      ],
    });
    const { input } = renderComposer("agt_pasted");
    const chip = screen.getByTestId("chat-attachment-chip-pasted");
    expect(chip.textContent).toContain("pasted.txt");
    expect(chip.textContent).toContain("90 lines");
    expect(sendButton().disabled).toBe(false);

    fireEvent.click(screen.getByTestId("chat-attachment-keep-inline"));
    expect(input.value).toBe(long);
    expect(screen.queryByTestId("chat-attachment-chip-pasted")).toBeNull();
    expect(stored("agt_pasted").files).toEqual([]);
    expect(stored("agt_pasted").text).toBe(long);
  });

  it("restores a picked file as a placeholder that holds the send until removed", () => {
    seed("agt_file", {
      text: "see attached",
      files: [{ name: "shot.png", size: 1234, mime: "image/png" }],
    });
    renderComposer("agt_file");
    const chip = screen.getByTestId("chat-attachment-chip-placeholder");
    expect(chip.textContent).toContain("shot.png");
    expect(chip.textContent).toContain("Needs re-attaching");
    expect(sendButton().disabled).toBe(true);
    expect(
      screen.getByTestId("chat-composer-reattach-hint").textContent
    ).toContain("shot.png");
    // Still persisted while it sits there.
    expect(stored("agt_file").files).toEqual([
      { name: "shot.png", size: 1234, mime: "image/png" },
    ]);

    fireEvent.click(screen.getByLabelText("Remove shot.png"));
    expect(screen.queryByTestId("chat-attachment-chip-placeholder")).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(stored("agt_file").files).toEqual([]);
  });

  it("re-attaching a placeholder's file replaces it and frees the send", () => {
    seed("agt_reattach", {
      text: "see attached",
      files: [
        { name: "shot.png", size: 3, mime: "image/png" },
        { name: "notes.txt", size: 5, mime: "text/plain" },
      ],
    });
    const { input } = renderComposer("agt_reattach");
    expect(
      screen.getAllByTestId("chat-attachment-chip-placeholder")
    ).toHaveLength(2);
    expect(sendButton().disabled).toBe(true);

    pasteFiles(input, [new File(["png"], "shot.png", { type: "image/png" })]);
    // One placeholder consumed — the file takes its slot, in its place — the
    // other still holds the send.
    expect(
      screen.getAllByTestId("chat-attachment-chip-placeholder")
    ).toHaveLength(1);
    expect(screen.getAllByTestId("context-file-item")).toHaveLength(1);
    expect(sendButton().disabled).toBe(true);
    expect(stored("agt_reattach").files).toEqual([
      { name: "shot.png", size: 3, mime: "image/png" },
      { name: "notes.txt", size: 5, mime: "text/plain" },
    ]);

    // A different file of the same name is not the one that was attached.
    pasteFiles(input, [
      new File(["another"], "notes.txt", { type: "text/plain" }),
    ]);
    expect(
      screen.getAllByTestId("chat-attachment-chip-placeholder")
    ).toHaveLength(1);
    expect(screen.getAllByTestId("context-file-item")).toHaveLength(2);

    pasteFiles(input, [
      new File(["12345"], "notes.txt", { type: "text/plain" }),
    ]);
    expect(screen.queryByTestId("chat-attachment-chip-placeholder")).toBeNull();
    expect(screen.getAllByTestId("context-file-item")).toHaveLength(3);
    expect(sendButton().disabled).toBe(false);
    expect(stored("agt_reattach").files.map((f) => f.name)).toEqual([
      "shot.png",
      "notes.txt",
      "notes.txt",
    ]);
  });

  it("lets a re-attach through at the attachment cap", () => {
    seed("agt_reattach_full", {
      files: Array.from({ length: 20 }, (_, i) => ({
        name: `f${i}.png`,
        size: 3,
        mime: "image/png",
      })),
    });
    const { input } = renderComposer("agt_reattach_full");
    pasteFiles(input, [new File(["png"], "f3.png", { type: "image/png" })]);
    expect(screen.queryByTestId("chat-composer-error")).toBeNull();
    expect(
      screen.getAllByTestId("chat-attachment-chip-placeholder")
    ).toHaveLength(19);
    expect(screen.getAllByTestId("context-file-item")).toHaveLength(1);
    expect(stored("agt_reattach_full").files).toHaveLength(20);
  });

  it("marks a paste whose body was dropped for size as needing another paste", () => {
    seed("agt_dropped", {
      files: [
        { name: "pasted.txt", size: 99_999, mime: "text/plain", pasted: null },
      ],
    });
    renderComposer("agt_dropped");
    const chip = screen.getByTestId("chat-attachment-chip-placeholder");
    expect(chip.textContent).toContain("Too large to keep");
    expect(sendButton().disabled).toBe(true);
  });

  it("caps the stored draft by dropping the pasted body, keeping the live chip", () => {
    const huge = "x".repeat(CHAT_DRAFT_MAX_BYTES + 10);
    const { input } = renderComposer("agt_cap");
    fireEvent.change(input, { target: { value: "note" } });
    pasteText(input, huge);
    // In this session the chip is real and sendable...
    expect(screen.getByTestId("chat-attachment-chip-pasted")).toBeTruthy();
    expect(sendButton().disabled).toBe(false);
    // ...but what hit storage fits the cap, with the body dropped.
    const draft = stored("agt_cap");
    expect(draft.text).toBe("note");
    expect(draft.files).toEqual([
      {
        name: "pasted.txt",
        size: huge.length,
        mime: "text/plain",
        pasted: null,
      },
    ]);
    expect(
      window.localStorage.getItem(storageKey("agt_cap"))!.length
    ).toBeLessThanOrEqual(CHAT_DRAFT_MAX_BYTES);
  });

  it("remembers a picked file's name only", () => {
    const { input } = renderComposer("agt_pick");
    pasteFiles(input, [new File(["png"], "shot.png", { type: "image/png" })]);
    expect(stored("agt_pick").files).toEqual([
      { name: "shot.png", size: 3, mime: "image/png" },
    ]);
    fireEvent.click(screen.getByLabelText("Remove shot.png"));
    expect(stored("agt_pick").files).toEqual([]);
  });

  it("clears what was sent and keeps what was typed meanwhile", async () => {
    let resolve!: () => void;
    const onSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        })
    );
    seed("agt_clear", {
      text: "ship it",
      links: ["https://example.com/pr"],
    });
    const { input } = renderComposer("agt_clear", { onSend });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("ship it", [
      { type: "link", url: "https://example.com/pr" },
    ]);

    fireEvent.change(input, { target: { value: "next thought" } });
    await act(async () => {
      resolve();
    });
    await waitFor(() => expect(input.value).toBe("next thought"));
    expect(stored("agt_clear")).toEqual({
      ...EMPTY_CHAT_DRAFT,
      text: "next thought",
    });
    expect(screen.queryByTestId("context-link-item")).toBeNull();
  });

  it("keeps the draft on a failed send", async () => {
    const onSend = vi.fn(() => Promise.reject(new Error("no terminal")));
    seed("agt_fail", { text: "important", links: ["https://example.com"] });
    const { input } = renderComposer("agt_fail", { onSend });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("chat-composer-error")).toBeTruthy()
    );
    expect(input.value).toBe("important");
    expect(stored("agt_fail").text).toBe("important");
    expect(stored("agt_fail").links).toEqual(["https://example.com"]);
  });

  it("reads a corrupt stored value as an empty draft", () => {
    usedAgentIds.add("agt_corrupt");
    window.localStorage.setItem(storageKey("agt_corrupt"), '{"text": 5}');
    const { input } = renderComposer("agt_corrupt");
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "fresh" } });
    expect(stored("agt_corrupt")).toEqual({
      ...EMPTY_CHAT_DRAFT,
      text: "fresh",
    });
  });

  it("keeps typing when storage refuses the write", () => {
    const { input } = renderComposer("agt_quota");
    fireEvent.change(input, { target: { value: "fits" } });
    expect(stored("agt_quota").text).toBe("fits");

    const setItem = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("quota", "QuotaExceededError");
      });
    fireEvent.change(input, { target: { value: "fits no more" } });
    expect(input.value).toBe("fits no more");
    expect(screen.queryByTestId("chat-composer-error")).toBeNull();
    expect(setItem).toHaveBeenCalled();
    // Storage still holds the last value that made it.
    expect(stored("agt_quota").text).toBe("fits");

    setItem.mockRestore();
    fireEvent.change(input, { target: { value: "fits again" } });
    expect(stored("agt_quota").text).toBe("fits again");
  });

  it("keeps local text and live files when another tab replaces or clears its draft", () => {
    const { input } = renderComposer("agt_tabs");
    fireEvent.change(input, { target: { value: "my unsent draft" } });
    pasteFiles(input, [new File(["png"], "shot.png", { type: "image/png" })]);
    const liveChip = screen.getByTestId("context-file-item");
    otherTabWrites("agt_tabs", { ...EMPTY_CHAT_DRAFT, text: "other draft" });
    otherTabWrites("agt_tabs", EMPTY_CHAT_DRAFT);
    expect(input.value).toBe("my unsent draft");
    expect(screen.getByTestId("context-file-item")).toBe(liveChip);
    expect(sendButton().disabled).toBe(false);
  });
});
