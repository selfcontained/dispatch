import { atom } from "jotai";
import { isSidebarPinPreference } from "./agent-sidebar-pins";
import { atomFamily } from "jotai/utils";

import { type CenterTab, isCenterTab } from "./center-tabs";
import {
  type ChatComposerDraft,
  EMPTY_CHAT_DRAFT,
  fitChatDraft,
  isChatComposerDraft,
} from "./chat-draft";
import { type IdeType } from "./ide-types";

export { type CenterTab } from "./center-tabs";

type AtomWithLocalStorageOptions<T> = {
  /** Disable live cross-tab replacement for tab-owned editable snapshots. */
  syncAcrossTabs?: boolean;
  /** Accept a plain string written by an older preference implementation. */
  legacyRawString?: boolean;
  /**
   * Shape check for what comes back from storage (user-editable, and maybe
   * written by another build). A value that fails it reads as
   * `initialValue`. Without one, whatever parses is trusted as a `T`.
   */
  validate?: (value: unknown) => value is T;
  /**
   * What actually gets written for a value — for state whose stored form is
   * a bounded, lossy snapshot of the in-memory one. The atom itself always
   * holds the value as set; only storage (and so other tabs, and the next
   * reload) sees the snapshot. Defaults to `JSON.stringify`.
   */
  serialize?: (value: T, previous: T) => string;
};

export function atomWithLocalStorage<T>(
  key: string,
  initialValue: T,
  options: AtomWithLocalStorageOptions<T> = {}
) {
  const parse = (raw: string): T => {
    let value: unknown;
    try {
      value = JSON.parse(raw);
      // An older unquoted string can itself be valid JSON (for example a
      // branch named "123" or "null"). Keep it as a string in that case.
      if (
        options.legacyRawString &&
        typeof initialValue === "string" &&
        typeof value !== "string"
      ) {
        value = raw;
      }
    } catch {
      // Older string preferences were stored without JSON quoting.
      if (!options.legacyRawString || typeof initialValue !== "string")
        throw new Error("Invalid stored value");
      value = raw;
    }
    if (options.validate && !options.validate(value)) return initialValue;
    return value as T;
  };
  const serialize = options.serialize ?? ((value: T) => JSON.stringify(value));

  const baseAtom = atom<T>(
    (() => {
      if (typeof window === "undefined") return initialValue;
      try {
        const stored = window.localStorage.getItem(key);
        if (stored === null) return initialValue;
        return parse(stored);
      } catch {
        return initialValue;
      }
    })()
  );

  // Subscribe to cross-tab `storage` events while any consumer of this
  // atom is mounted, so a write in tab A propagates to tab B without a
  // reload. Same-tab writes still go through the derived setter below.
  // (`storage` only fires for changes from *other* tabs, so there's no
  // self-echo to worry about.)
  baseAtom.onMount = (setSelf) => {
    if (typeof window === "undefined" || options.syncAcrossTabs === false)
      return;
    const handle = (event: StorageEvent) => {
      if (event.key !== key) return;
      if (event.newValue === null) {
        setSelf(initialValue);
        return;
      }
      try {
        setSelf(parse(event.newValue));
      } catch {
        // Ignore malformed payloads from other tabs — keep current state.
      }
    };
    window.addEventListener("storage", handle);
    return () => window.removeEventListener("storage", handle);
  };

  const derivedAtom = atom(
    (get) => get(baseAtom),
    (
      _get,
      set,
      update: T | ((prev: T) => T),
      writeOptions?: { persist?: boolean }
    ) => {
      const prevValue = _get(baseAtom);
      const nextValue =
        typeof update === "function"
          ? (update as (prev: T) => T)(prevValue)
          : update;
      // An update that hands back the current value changes nothing here,
      // so it must not touch storage either: another tab may have written
      // a newer value since this one was read, and re-writing our copy
      // would fire a `storage` event there and clobber it with stale data.
      if (Object.is(nextValue, prevValue)) return;
      set(baseAtom, nextValue);
      if (writeOptions?.persist === false) return;
      try {
        window.localStorage.setItem(key, serialize(nextValue, prevValue));
      } catch {
        // Quota exceeded, storage disabled, or a serializer bug: the
        // in-memory value is already set and stays the truth for this
        // session; it just will not outlive it.
      }
    }
  );

  return derivedAtom;
}

export const leftSidebarOpenAtom = atomWithLocalStorage(
  "dispatch:leftSidebarOpen",
  true
);

// URL project scope wins; this preference restores it after unscoped detours
// or a fresh visit. Store the sorted project scope key, or null for All.
export const selectedProjectIdAtom = atomWithLocalStorage<string | null>(
  "dispatch:selectedProjectId",
  null,
  {
    validate: (value): value is string | null =>
      value === null || (typeof value === "string" && value.length > 0),
  }
);

// A scope remembers only an ID. The URL still owns the active agent/tab/thread.
export const lastAgentIdAtomFamily = atomFamily((projectId: string | null) =>
  atomWithLocalStorage<string | null>(
    `dispatch:lastAgentId:${projectId === null ? "all" : `project:${projectId}`}`,
    null,
    {
      validate: (value): value is string | null =>
        value === null ||
        (typeof value === "string" && value.trim().length > 0),
    }
  )
);

// null means no layout chosen for this project yet; the route picks a
// width-based default without saving it.
export const taskLayoutAtomFamily = atomFamily((projectId: string) =>
  atomWithLocalStorage<"board" | "list" | null>(
    `dispatch:taskLayout:${projectId}`,
    null,
    {
      validate: (value): value is "board" | "list" | null =>
        value === null || value === "board" || value === "list",
    }
  )
);
// One flag per major: dismissing v2 holds through 2.0.1 and later, and only
// a newer major (v3) brings the banner back.
export const majorUpdateDismissedAtomFamily = atomFamily((major: number) =>
  atomWithLocalStorage<boolean>(
    `dispatch:majorUpdateDismissed:v${major}`,
    false,
    { validate: (value): value is boolean => typeof value === "boolean" }
  )
);
// null means no explicit launch choice yet; dashboard scope supplies the default.
export const createAgentLocationPrefAtom = atomWithLocalStorage<{
  mode: "project" | "folder";
  projectId: string | null;
} | null>("dispatch:createAgentLocation", null, {
  validate: (
    value
  ): value is { mode: "project" | "folder"; projectId: string | null } | null =>
    value === null ||
    (typeof value === "object" &&
      "mode" in value &&
      (value.mode === "project" || value.mode === "folder") &&
      "projectId" in value &&
      (value.projectId === null ||
        (typeof value.projectId === "string" && value.projectId.length > 0))),
});

// Per-runner last-used folder for the Create Agent dialog, keyed by opaque
// launch target key so one runner's path never leaks onto another.
export const createAgentLastCwdAtomFamily = atomFamily((targetKey: string) =>
  atomWithLocalStorage<string>(`dispatch:lastUsedAgentCwd:${targetKey}`, "", {
    validate: (value): value is string => typeof value === "string",
  })
);
// The right-hand drawer's width, dragged by its left edge. One width for the
// client: the sidebar and every agent's thread drawer share it. null until
// someone resizes it, so the default in drawer-constants stays the default.
// Stored as dragged; it is clamped to the viewport where it is read, so a
// width saved on a wide monitor comes back whole when the window does.
export const drawerWidthAtom = atomWithLocalStorage<number | null>(
  "dispatch:drawerWidth",
  null,
  {
    validate: (value): value is number | null =>
      value === null || (typeof value === "number" && Number.isFinite(value)),
  }
);

// The left navigation sidebar's width, dragged by its right edge. null until
// someone resizes it, so the default in drawer-constants stays the default.
// Clamped where it is read, so a changed cap applies to a saved width too.
export const navSidebarWidthAtom = atomWithLocalStorage<number | null>(
  "dispatch:navSidebarWidth",
  null,
  {
    validate: (value): value is number | null =>
      value === null || (typeof value === "number" && Number.isFinite(value)),
  }
);

export const soundCuesEnabledAtom = atomWithLocalStorage(
  "dispatch:soundCuesEnabled",
  true
);

export const preferredIdeAtom = atomWithLocalStorage<IdeType>(
  "dispatch:preferredIde",
  "vscode"
);

// Per-cwd preferences for the Create Agent dialog. Each cwd gets its own
// atom backed by localStorage; the family caches them by trimmed cwd.
export const createPersonaPrefAtom = atomFamily((cwd: string) =>
  atomWithLocalStorage<string | null>(`dispatch:persona:${cwd}`, null)
);
export const createNewBranchPrefAtom = atomFamily((cwd: string) =>
  atomWithLocalStorage<boolean>(`dispatch:createNewBranch:${cwd}`, true)
);
export const createUseWorktreePrefAtom = atomFamily((cwd: string) =>
  atomWithLocalStorage<boolean>(`dispatch:useWorktree:${cwd}`, true)
);
export const createFullAccessPrefAtom = atomFamily((cwd: string) =>
  atomWithLocalStorage<boolean>(`dispatch:fullAccess:${cwd}`, true)
);
type BranchPreference = string | { key: string; defaultValue: string };
const branchPreference = (value: BranchPreference) =>
  typeof value === "string" ? { key: value, defaultValue: "" } : value;
export const createBaseBranchPrefAtom = atomFamily(
  (value: BranchPreference) => {
    const config = branchPreference(value);
    return atomWithLocalStorage<string>(
      `dispatch:baseBranch:${config.key}`,
      config.defaultValue,
      { legacyRawString: true }
    );
  },
  (a, b) =>
    branchPreference(a).key === branchPreference(b).key &&
    branchPreference(a).defaultValue === branchPreference(b).defaultValue
);

// Per-project, per-runtime model preference for the Create Agent dialog.
// null is intentional: it means leave model selection to the CLI.
export const createAgentModelPrefAtom = atomFamily((key: string) =>
  atomWithLocalStorage<string | null>(`dispatch:model:${key}`, null)
);

// Per-project, per-runtime, per-model effort preference for the Create Agent
// dialog. Keyed by model because each model offers its own effort levels.
// null means Default: leave effort to the agent's own settings.
export const createAgentEffortPrefAtom = atomFamily((key: string) =>
  atomWithLocalStorage<string | null>(`dispatch:effort:${key}`, null)
);

// Per-project, per-runtime model preference for the persona launcher.
// Kept separate from the Create Agent preference so picking a heavier model
// for reviewers doesn't change what new agents are created with.
export const reviewAgentModelPrefAtom = atomFamily((key: string) =>
  atomWithLocalStorage<string | null>(`dispatch:reviewModel:${key}`, null)
);

// Per-tag dismissal flag for the "release available" toast. Dismissing
// vX.Y.Z prevents that toast from re-showing for the same tag, but a
// newer tag still triggers a fresh toast on its own atom.
export const dismissedReleaseToastAtomFamily = atomFamily((tag: string) =>
  atomWithLocalStorage<boolean>(`dispatch:dismissedReleaseToast:${tag}`, false)
);

export type DiffViewType = "unified" | "split";

export const diffViewTypeAtom = atomWithLocalStorage<DiffViewType>(
  "dispatch:diffViewType",
  "unified"
);

export const diffIgnoreWhitespaceAtom = atomWithLocalStorage<boolean>(
  "dispatch:diffIgnoreWhitespace",
  true
);

export const diffIncludeUncommittedAtom = atomWithLocalStorage<boolean>(
  "dispatch:diffIncludeUncommitted",
  true
);

export const diffHideTestFilesAtom = atomWithLocalStorage<boolean>(
  "dispatch:diffHideTestFiles",
  false
);

/** Which comparison the Changes pane uses for a modified image. */
export type DiffImageCompareMode = "two-up" | "swipe" | "onion";

export const diffImageCompareModeAtom =
  atomWithLocalStorage<DiffImageCompareMode>(
    "dispatch:diffImageCompareMode",
    "two-up"
  );

export const diffFileTreeOpenAtom = atomWithLocalStorage<boolean>(
  "dispatch:diffFileTreeOpen",
  true
);

export const agentSidebarOrderAtom = atomWithLocalStorage<string[]>(
  "dispatch:agentSidebarOrder",
  []
);

// Browser-local session preferences, independent of project visibility and manual order.
export const agentSidebarPinsAtom = atomWithLocalStorage<string[]>(
  "dispatch:agentSidebarPins",
  [],
  { validate: isSidebarPinPreference }
);

export function reconcileAgentSidebarOrder(
  storedOrder: readonly string[],
  agentIds: readonly string[]
): string[] {
  const liveIds = new Set(agentIds);
  const seen = new Set<string>();
  const nextOrder: string[] = [];

  for (const agentId of agentIds) {
    if (storedOrder.includes(agentId) || seen.has(agentId)) continue;
    seen.add(agentId);
    nextOrder.push(agentId);
  }

  for (const agentId of storedOrder) {
    if (!liveIds.has(agentId) || seen.has(agentId)) continue;
    seen.add(agentId);
    nextOrder.push(agentId);
  }

  return nextOrder;
}

/**
 * The right sidebar's tabs: the Inbox (what the stream needs from the user
 * right now, and the links it produced) and the agent's files.
 */
export const DRAWER_TABS = ["inbox", "files", "terminal"] as const;

export type DrawerTab = (typeof DRAWER_TABS)[number];

/** A stored tab id; anything unknown (an old rail/pins/reviews/surface tab) is the Inbox. */
export function asDrawerTab(tab: unknown): DrawerTab {
  return (DRAWER_TABS as readonly unknown[]).includes(tab)
    ? (tab as DrawerTab)
    : "inbox";
}

type AgentScopedStorageDomain = {
  prefix: string;
  agentIdFromSuffix?: (suffix: string) => string | undefined;
};

/** Removes stale agent-owned keys in one pass without touching other storage. */
function reconcileAgentScopedStorageDomains(
  agentIds: Iterable<string>,
  domains: readonly AgentScopedStorageDomain[]
): void {
  if (typeof window === "undefined") return;

  const liveAgentIds = new Set(agentIds);
  const keysToDelete: string[] = [];

  for (let i = 0; i < window.localStorage.length; i += 1) {
    const key = window.localStorage.key(i);
    if (!key) continue;

    const domain = domains.find(({ prefix }) => key.startsWith(prefix));
    if (!domain) continue;

    const suffix = key.slice(domain.prefix.length);
    const agentId = (domain.agentIdFromSuffix?.(suffix) ?? suffix).trim();
    if (!agentId || liveAgentIds.has(agentId)) continue;
    keysToDelete.push(key);
  }

  keysToDelete.forEach((key) => window.localStorage.removeItem(key));
}

export type DrawerState = {
  isOpen: boolean;
  activeTab: DrawerTab;
  // When true (desktop only), the sidebar takes layout space and shrinks the
  // content. When false, the sidebar floats over the content as a drawer
  // that slides in/out without shifting layout. Default is false.
  isPinned: boolean;
};

export const defaultDrawerState: DrawerState = {
  isOpen: false,
  activeTab: "inbox",
  isPinned: false,
};

export const inactiveDrawerStateAtom = atom<DrawerState>(defaultDrawerState);

export const DRAWER_STATE_STORAGE_PREFIX = "dispatch:drawerState:";

export const drawerStateAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<DrawerState>(
    `${DRAWER_STATE_STORAGE_PREFIX}${agentId}`,
    defaultDrawerState
  )
);

export function reconcileDrawerStateStorage(agentIds: Iterable<string>): void {
  reconcileAgentScopedStorageDomains(agentIds, [
    { prefix: DRAWER_STATE_STORAGE_PREFIX },
  ]);
}

// ---------------------------------------------------------------------------
// Diff view state — per-agent collapsed files/dirs and scroll position
// ---------------------------------------------------------------------------

export type DiffViewState = {
  collapsedFiles: string[];
  collapsedDirs: string[];
  scrollTop: number;
  /** File-relative anchor survives changes to estimated offscreen heights. */
  scrollAnchor?: { path: string; offset: number };
};

const defaultDiffViewState: DiffViewState = {
  collapsedFiles: [],
  collapsedDirs: [],
  scrollTop: 0,
};

export type PersistedDraftComment = {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  comment: string;
  /** The finding's severity once the review is posted; `minor` when unset. */
  severity?: "blocker" | "major" | "minor" | "nit";
};

type ReviewDraftState = {
  reviewMode: boolean;
  drafts: PersistedDraftComment[];
  nextId: number;
};

const defaultReviewDraftState: ReviewDraftState = {
  reviewMode: false,
  drafts: [],
  nextId: 0,
};

export const REVIEW_DRAFTS_STORAGE_PREFIX = "dispatch:review-drafts:";

export const reviewDraftAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<ReviewDraftState>(
    `${REVIEW_DRAFTS_STORAGE_PREFIX}${agentId}`,
    defaultReviewDraftState
  )
);

export const DIFF_VIEW_STATE_STORAGE_PREFIX = "dispatch:diffViewState:";

export const diffViewStateAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<DiffViewState>(
    `${DIFF_VIEW_STATE_STORAGE_PREFIX}${agentId}`,
    defaultDiffViewState
  )
);

export function reconcileDiffViewStateStorage(
  agentIds: Iterable<string>
): void {
  reconcileAgentScopedStorageDomains(agentIds, [
    { prefix: DIFF_VIEW_STATE_STORAGE_PREFIX },
  ]);
}

// ---------------------------------------------------------------------------
// Split pane state — per-agent split/single mode and pane sizes
// ---------------------------------------------------------------------------

export type SplitPaneMode = "single" | "split";

/** What the layout renders: sides drawn from the current tab set only. */
export type SplitPaneState = {
  mode: SplitPaneMode;
  left: CenterTab;
  right: CenterTab;
  sizes: [number, number];
};

export const defaultSplitPaneState: SplitPaneState = {
  mode: "single",
  left: "agent",
  right: "changes",
  sizes: [50, 50],
};

/** Stored values are user-editable localStorage; anything off-shape reads as the default. */
export function isSplitPaneState(value: unknown): value is SplitPaneState {
  if (!value || typeof value !== "object") return false;
  const state = value as Record<string, unknown>;
  return (
    (state.mode === "single" || state.mode === "split") &&
    isCenterTab(state.left) &&
    isCenterTab(state.right) &&
    Array.isArray(state.sizes) &&
    state.sizes.length === 2 &&
    state.sizes.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

export const inactiveSplitPaneStateAtom = atom<SplitPaneState>(
  defaultSplitPaneState
);

export const SPLIT_PANE_STATE_STORAGE_PREFIX = "dispatch:splitPaneV2:";

export const splitPaneStateAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<SplitPaneState>(
    `${SPLIT_PANE_STATE_STORAGE_PREFIX}${agentId}`,
    defaultSplitPaneState,
    { validate: isSplitPaneState }
  )
);

export const streamTextSizes = [12, 14, 18, 22] as const;
type StreamTextSize = (typeof streamTextSizes)[number];

export const streamTextSizeAtom = atomWithLocalStorage<StreamTextSize>(
  "dispatch:streamTextSize",
  14,
  {
    validate: (value): value is StreamTextSize =>
      streamTextSizes.some((size) => size === value),
  }
);

// A standing chat display preference, shared by normal and split-pane headers.
export const chatShowLastMessageAtom = atomWithLocalStorage<boolean>(
  "dispatch:chatShowLastMessage",
  true,
  { validate: (value): value is boolean => typeof value === "boolean" }
);

export const chatShowBackgroundTurnsAtom = atomWithLocalStorage<boolean>(
  "dispatch:chatShowBackgroundTurns",
  false,
  { validate: (value): value is boolean => typeof value === "boolean" }
);

export const chatShowProgressTextAtom = atomWithLocalStorage<boolean>(
  "dispatch:chatShowProgressText",
  false,
  { validate: (value): value is boolean => typeof value === "boolean" }
);

// ---------------------------------------------------------------------------
// Chat composer drafts — what was typed and attached but not yet sent, per
// agent. The atom holds the full draft; storage gets `fitChatDraft`'s
// bounded snapshot of it. See lib/chat-draft.ts for the shape and the cap.
// ---------------------------------------------------------------------------

export const CHAT_DRAFT_STORAGE_PREFIX = "dispatch:chatDraft:";

export const chatDraftAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<ChatComposerDraft>(
    `${CHAT_DRAFT_STORAGE_PREFIX}${agentId}`,
    EMPTY_CHAT_DRAFT,
    {
      // Persist for reload, but another tab must never replace this editor.
      syncAcrossTabs: false,
      validate: isChatComposerDraft,
      serialize: (draft) => JSON.stringify(fitChatDraft(draft)),
    }
  )
);

/** Inline answers keep uploaded file IDs as well as text across row unmounts. */
export type QuestionDraft = {
  text: string;
  files: { id: number; name: string }[];
};
export const EMPTY_QUESTION_DRAFT: QuestionDraft = { text: "", files: [] };
export const questionDraftAtomFamily = atomFamily((key: string) =>
  atomWithLocalStorage<QuestionDraft>(
    `dispatch:questionDraft:${key}`,
    EMPTY_QUESTION_DRAFT,
    {
      validate: (value): value is QuestionDraft => {
        if (!value || typeof value !== "object") return false;
        const draft = value as QuestionDraft;
        return (
          typeof draft.text === "string" &&
          Array.isArray(draft.files) &&
          draft.files.every(
            (file) =>
              file &&
              Number.isSafeInteger(file.id) &&
              typeof file.name === "string"
          )
        );
      },
    }
  )
);

/** Write-ahead post copies; null retains an already-recovered notice. */
export type PendingChatDrafts = Record<string, ChatComposerDraft | null>;
export const CHAT_PENDING_DRAFT_STORAGE_PREFIX = "dispatch:chatPendingDrafts:";
export function isPendingChatDrafts(
  value: unknown
): value is PendingChatDrafts {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every(
      (draft) => draft === null || isChatComposerDraft(draft)
    )
  );
}
export const chatPendingDraftsAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<PendingChatDrafts>(
    `${CHAT_PENDING_DRAFT_STORAGE_PREFIX}${agentId}`,
    {},
    {
      // Recovery belongs to this tab; reload reads persisted orphan copies.
      syncAcrossTabs: false,
      validate: isPendingChatDrafts,
      serialize: (pending, previous) => {
        // Tabs own separate views, but the recovery journal must retain
        // every tab's outstanding posts. Persist only this tab's changes.
        const raw = window.localStorage.getItem(
          `${CHAT_PENDING_DRAFT_STORAGE_PREFIX}${agentId}`
        );
        let stored: unknown = {};
        try {
          stored = raw ? JSON.parse(raw) : {};
        } catch {
          // Replace a malformed journal rather than losing the recovery copy.
        }
        const merged: PendingChatDrafts = isPendingChatDrafts(stored)
          ? { ...stored }
          : {};
        for (const id of Object.keys(previous)) {
          if (!(id in pending)) delete merged[id];
        }
        for (const [id, draft] of Object.entries(pending)) {
          if (draft !== previous[id])
            merged[id] = draft ? fitChatDraft(draft) : null;
        }
        return JSON.stringify(merged);
      },
    }
  )
);

export function reconcileSplitPaneStateStorage(
  agentIds: Iterable<string>
): void {
  reconcileAgentScopedStorageDomains(agentIds, [
    { prefix: SPLIT_PANE_STATE_STORAGE_PREFIX },
  ]);
}

const AGENT_SCOPED_STORAGE_DOMAINS: readonly AgentScopedStorageDomain[] = [
  { prefix: DRAWER_STATE_STORAGE_PREFIX },
  { prefix: REVIEW_DRAFTS_STORAGE_PREFIX },
  { prefix: DIFF_VIEW_STATE_STORAGE_PREFIX },
  { prefix: SPLIT_PANE_STATE_STORAGE_PREFIX },
  { prefix: CHAT_DRAFT_STORAGE_PREFIX },
];

/** Reconciles every per-agent persisted UI state in a single storage scan. */
export function reconcileAgentScopedStorage(agentIds: Iterable<string>): void {
  reconcileAgentScopedStorageDomains(agentIds, AGENT_SCOPED_STORAGE_DOMAINS);
}

/** One row the Chat feed can be put back against: which row, and where it sat. */
export type ChatScrollAnchor = {
  entryId: string;
  /** The row's top edge, relative to the top of the viewport. */
  offset: number;
};

/** Where a reader was in one agent's Chat feed. */
export type ChatScrollPosition = {
  /** At the bottom on the way out: reopen following the feed. */
  following: boolean;
  /** Visible rows, top first, for restoring the scroll position. */
  anchors: ChatScrollAnchor[];
};

function isChatScrollPosition(
  value: unknown
): value is ChatScrollPosition | null {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const v = value as Partial<ChatScrollPosition>;
  return (
    typeof v.following === "boolean" &&
    Array.isArray(v.anchors) &&
    v.anchors.every(
      (a) =>
        typeof a === "object" &&
        a !== null &&
        typeof (a as ChatScrollAnchor).entryId === "string" &&
        typeof (a as ChatScrollAnchor).offset === "number"
    )
  );
}

/**
 * Where the reader was in each agent's Chat feed, so switching agents and
 * reloading the page both put them back on the row they were reading.
 */
export const chatScrollPositionAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<ChatScrollPosition | null>(
    `dispatch:chat-scroll:${agentId}`,
    null,
    { validate: isChatScrollPosition }
  )
);

/** Sidebar-only dismissals by `previewId`; a newly opened preview remains visible. */
export const hiddenAgentPreviewsAtomFamily = atomFamily((agentId: string) =>
  atomWithLocalStorage<string[]>(
    `dispatch:hidden-agent-previews:v2:${agentId}`,
    [],
    {
      validate: (value): value is string[] =>
        Array.isArray(value) && value.every((id) => typeof id === "string"),
    }
  )
);

/** Device-local notification dismissals, bounded by the history window. */
export const dismissedAttentionAtom = atomWithLocalStorage<
  Record<string, string>
>(
  "dispatch:dismissedAttention",
  {},
  {
    validate: (value): value is Record<string, string> =>
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).every(
        (at) => typeof at === "string" && Number.isFinite(Date.parse(at))
      ),
  }
);
