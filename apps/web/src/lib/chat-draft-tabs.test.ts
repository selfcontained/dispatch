// @vitest-environment jsdom
import { createStore } from "jotai";
import { afterEach, describe, expect, it } from "vitest";
import {
  recoverChatPost,
  mergeChatDrafts,
  readChatRecoveryState,
  persistRecoveredChatDraft,
} from "@/components/app/chat/chat-post-recovery";
import { EMPTY_CHAT_DRAFT } from "./chat-draft";
import {
  CHAT_DRAFT_STORAGE_PREFIX,
  CHAT_PENDING_DRAFT_STORAGE_PREFIX,
  chatDraftAtomFamily,
  chatPendingDraftsAtomFamily,
} from "./store";

const agentId = "draft-tab-test";
const draftKey = CHAT_DRAFT_STORAGE_PREFIX + agentId;
const pendingKey = CHAT_PENDING_DRAFT_STORAGE_PREFIX + agentId;
const draft = (text: string) => ({ ...EMPTY_CHAT_DRAFT, text });
const cleanup: (() => void)[] = [];
function tabs() {
  const atom = chatDraftAtomFamily(agentId);
  const a = createStore();
  const b = createStore();
  cleanup.push(
    a.sub(atom, () => {}),
    b.sub(atom, () => {})
  );
  return { a, b, atom };
}
function storageEvent(key: string, value: unknown) {
  const newValue = JSON.stringify(value);
  localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}
afterEach(() => {
  cleanup.splice(0).forEach((unsubscribe) => unsubscribe());
  chatDraftAtomFamily.remove(agentId);
  chatPendingDraftsAtomFamily.remove(agentId);
  localStorage.clear();
});

describe("tab-owned chat drafts", () => {
  it("keeps each edited draft when another tab types or sends", () => {
    const { a, b, atom } = tabs();
    a.set(atom, draft("Tab A is typing"));
    b.set(atom, draft("Tab B is typing"));
    storageEvent(draftKey, b.get(atom));
    expect(a.get(atom)).toEqual(draft("Tab A is typing"));
    b.set(atom, EMPTY_CHAT_DRAFT);
    storageEvent(draftKey, b.get(atom));
    expect(a.get(atom)).toEqual(draft("Tab A is typing"));
    expect(b.get(atom)).toEqual(EMPTY_CHAT_DRAFT);
  });

  it("ignores delayed events after clear and restores the last saved write on reload", () => {
    const { a, b, atom } = tabs();
    a.set(atom, draft("old draft"));
    const stale = a.get(atom);
    a.set(atom, EMPTY_CHAT_DRAFT);
    // The delayed notification is older than the current persisted value.
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: draftKey,
        newValue: JSON.stringify(stale),
      })
    );
    expect(a.get(atom)).toEqual(EMPTY_CHAT_DRAFT);
    b.set(atom, draft("last saved draft"));
    storageEvent(draftKey, b.get(atom));
    expect(a.get(atom)).toEqual(EMPTY_CHAT_DRAFT);
    chatDraftAtomFamily.remove(agentId);
    const reloaded = createStore();
    expect(reloaded.get(chatDraftAtomFamily(agentId))).toEqual(
      draft("last saved draft")
    );
  });

  it("preserves other tabs’ recovery copies when its own send completes", () => {
    const { a, b } = tabs();
    const pending = chatPendingDraftsAtomFamily(agentId);
    a.set(pending, { a: draft("A is sending") });
    b.set(pending, { b: draft("B is sending") });
    a.set(pending, {});
    expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual({
      b: draft("B is sending"),
    });
  });

  it("replaces a malformed recovery journal when persisting a send", () => {
    const { a } = tabs();
    localStorage.setItem(pendingKey, "invalid json");
    a.set(chatPendingDraftsAtomFamily(agentId), { a: draft("recover me") });
    expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual({
      a: draft("recover me"),
    });
  });

  it("does not import another tab's in-flight recovery copy", () => {
    const { a, b } = tabs();
    const pending = chatPendingDraftsAtomFamily(agentId);
    cleanup.push(
      a.sub(pending, () => {}),
      b.sub(pending, () => {})
    );
    b.set(pending, { post: draft("B is sending") });
    storageEvent(pendingKey, b.get(pending));
    expect(a.get(pending)).toEqual({});
    expect(b.get(pending)).toEqual({ post: draft("B is sending") });
  });
});

it("keeps split recoveries durable exactly once without mixing live drafts", async () => {
  const previous = Object.getOwnPropertyDescriptor(navigator, "locks");
  const held = new Set<string>();
  const waiting = new Map<string, (() => void)[]>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (
        name: string,
        options: { ifAvailable?: boolean },
        callback: (lock: object | null) => unknown
      ) => {
        if (held.has(name)) {
          if (options.ifAvailable) return callback(null);
          await new Promise<void>((resolve) => {
            waiting.set(name, [...(waiting.get(name) ?? []), resolve]);
          });
        }
        held.add(name);
        try {
          return await callback({});
        } finally {
          held.delete(name);
          waiting.get(name)?.shift()?.();
        }
      },
    },
  });
  try {
    const { a, b, atom } = tabs();
    const pending = chatPendingDraftsAtomFamily(agentId);
    a.set(atom, draft("D"));
    b.set(atom, draft("D"));
    a.set(pending, { x: draft("X") });
    b.set(pending, { y: draft("Y") });
    const recover = (store: typeof a, id: string) =>
      recoverChatPost(
        id,
        () => {
          const latest = readChatRecoveryState(
            agentId,
            store.get(pending),
            store.get(atom)
          );
          const post = latest.pending[id];
          if (!post) return;
          persistRecoveredChatDraft(
            agentId,
            mergeChatDrafts(post, latest.draft)
          );
          store.set(atom, (current) => mergeChatDrafts(post, current), {
            persist: false,
          });
          store.set(pending, (current) => ({ ...current, [id]: null }));
        },
        agentId
      );
    // A holds the agent recovery lock while B attempts a different post.
    await Promise.all([recover(a, "x"), recover(b, "y")]);
    expect(b.get(atom)).toEqual(draft("Y\n\nD"));
    await recover(b, "x");
    expect(a.get(atom)).toEqual(draft("X\n\nD"));
    expect(b.get(atom)).toEqual(draft("Y\n\nD"));
    chatDraftAtomFamily.remove(agentId);
    expect(createStore().get(chatDraftAtomFamily(agentId))).toEqual(
      draft("Y\n\nX\n\nD")
    );
    expect(JSON.parse(localStorage.getItem(pendingKey)!)).toEqual({
      x: null,
      y: null,
    });
  } finally {
    if (previous) Object.defineProperty(navigator, "locks", previous);
    else Reflect.deleteProperty(navigator, "locks");
  }
});
