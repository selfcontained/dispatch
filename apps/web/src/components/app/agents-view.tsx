import { OpenPreview, type PreviewTarget } from "./live-preview/target";
import { agentRoute } from "@/lib/agent-routes";
import { BackgroundWorkButton } from "./background-work-button";
import { TaskModal } from "./tasks/task-modal";
import {
  useFollowRouteAgentProject,
  useProjectNavigate,
  useProjectScope,
} from "@/hooks/use-projects";
import { ScheduledMessagesButton } from "./scheduled-messages-button";
import { PendingInputsButton } from "./chat/pending-inputs-button";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

const FilesPane = lazy(() =>
  import("./files-pane").then((module) => ({ default: module.FilesPane }))
);
import { Routes, Route, useParams, useSearchParams } from "react-router-dom";

import { type CenterTab } from "@/lib/store";

import { ComposerActivityProvider } from "./chat/turn/composer-activity-context";
import { AgentPane, ChatFiltersButton } from "@/components/app/agent-pane";
import { ChangesTab } from "@/components/app/changes-tab";
import { SplitDropZones } from "@/components/app/split-drop-zones";
import { CenterPaneSplit } from "@/components/app/center-pane-split";
import { useVisibleDiffStats } from "@/hooks/use-agent-diff-stats";
import { useCenterPaneLayout } from "@/hooks/use-center-pane-layout";

import { AgentListContent } from "@/components/app/agent-sidebar";
import { AgentsViewHeader } from "@/components/app/agents-view-header";
import {
  agentProjectRoot,
  isFullAccessEnabled,
  readLastUsedAgentType,
} from "@/components/app/agents-view-utils";
import { AgentsViewDialogs } from "@/components/app/agents-view-dialogs";
import { Drawer, DrawerContent, DrawerFrame } from "@/components/app/drawer";
import { drawerPinnedReserve } from "@/components/app/drawer-constants";
import { THREAD_KEEP_OPEN, ThreadDrawer } from "@/components/app/thread-drawer";
import { type NavSection } from "@/components/app/sidebar-shell";
import { type Agent, type AgentVisualState } from "@/components/app/types";
import { Sheet } from "@/components/ui/sheet";
import { CENTER_PANE_ID, centerTabLabel } from "@/lib/center-tabs";
import {
  NavigationSidebar,
  useNavSidebarWidth,
} from "@/components/app/navigation-sidebar";
import { uploadAgentFile } from "@/lib/file-upload";
import { type AgentType } from "@/lib/agent-types";
import { type IdeType } from "@/lib/ide-types";
import { cn } from "@/lib/utils";
import { agentsInProjectScope } from "@/lib/agent-lineage";
import { useAgentActions } from "@/hooks/use-agent-actions";
import { useAgentSelectionMemory } from "@/hooks/use-agent-selection-memory";
import { useAgents } from "@/hooks/use-agents";
import { useAgentChatUnread } from "@/hooks/use-chat-unread-summary";
import { useFiles } from "@/hooks/use-files";
import { useInbox } from "@/hooks/use-inbox";
import { useDrawerRoute } from "@/hooks/use-drawer-route";
import { useDrawerState } from "@/hooks/use-drawer-state";
import { useAgentsViewRouting } from "@/hooks/use-agents-view-routing";
import { useAgentHotkeys } from "@/hooks/use-agent-hotkeys";
import {
  useExpandedAgent,
  useExpandedAgentSync,
} from "@/hooks/use-expanded-agent";
import { LoadingSkeleton } from "@/components/ui/skeleton";

type AgentsViewProps = {
  enabledAgentTypes: AgentType[];
  enabledIdes: IdeType[];
  isMobile: boolean;
  leftOpen: boolean;
  leftPanelOpen: boolean;
  mobileLeftOpen: boolean;
  mobileDrawerOpen: boolean;
  setLeftOpen: (open: boolean) => void;
  setMobileLeftOpen: (open: boolean) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  handleSetLeftPanelOpen: (open: boolean) => void;
  pulsingNavItem: string | null;
  triggerNavAnimation: (navItem: string) => void;
  onNavigateSection: (section: NavSection) => void;
};

export function AgentsView({
  enabledAgentTypes,
  enabledIdes,
  isMobile,
  leftOpen,
  leftPanelOpen,
  mobileLeftOpen,
  mobileDrawerOpen,
  setLeftOpen,
  setMobileLeftOpen,
  setMobileDrawerOpen,
  handleSetLeftPanelOpen,
  pulsingNavItem,
  triggerNavAnimation,
  onNavigateSection,
}: AgentsViewProps): JSX.Element {
  const { scopeKey, selectionScopeKey } = useProjectScope();
  const { agentId: routeAgentId } = useParams();
  const navTo = useProjectNavigate();

  const {
    agents,
    agentsLoaded,
    validatedSelectedAgentId,
    selectedAgent,
    overflowAgentId,
    setOverflowAgentId,
    agentVisualState,
  } = useAgents(true, routeAgentId ?? null, selectionScopeKey);

  useFollowRouteAgentProject(routeAgentId ?? null, agents, agentsLoaded);
  const scopedAgents = useMemo(
    () => agentsInProjectScope(agents, scopeKey),
    [agents, scopeKey]
  );

  useAgentSelectionMemory({
    projectId: selectionScopeKey,
    agents,
    agentsLoaded,
    selectedAgentId: validatedSelectedAgentId,
  });

  const { changesMatch, filesMatch, centerTabResolved, onTabChange } =
    useAgentsViewRouting({
      routeAgentId,
      agentsLoaded,
      validatedSelectedAgentId,
    });
  const [createOpen, setCreateOpen] = useState(false);
  const [requestedCreateType, setRequestedCreateType] =
    useState<AgentType | null>(null);
  const [lastUsedAgentType, setLastUsedAgentType] = useState<AgentType | null>(
    () => readLastUsedAgentType()
  );
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Agent | null>(null);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [stopTarget, setStopTarget] = useState<Agent | null>(null);

  const { expandedAgentId, setExpandedAgentId, toggleAgentDetails } =
    useExpandedAgent();

  // A thread replaces the sidebar in the right-hand slot. Its URL is the
  // navigation state; useDrawerState takes the sidebar down when it opens.
  const hasActiveAgent = Boolean(validatedSelectedAgentId);
  const drawerRoute = useDrawerRoute();
  const { openThread: openDrawerThread, closeAll: closeDrawerPages } =
    drawerRoute;
  // Escape leaves a finding for its review before it leaves the thread.
  const escapeThread = drawerRoute.findingId
    ? drawerRoute.back
    : closeDrawerPages;
  const [taskPaneParams] = useSearchParams();
  const threadDrawerOpen =
    drawerRoute.depth > 0 && hasActiveAgent && !taskPaneParams.has("task");
  const taskPaneOpen = taskPaneParams.has("task");

  const sidebarAgentId = validatedSelectedAgentId;
  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const {
    drawerOpen,
    drawerPanelOpen,
    drawerActiveTab,
    drawerPinned,
    setDrawerOpen: setDrawerOpenState,
    setDrawerActiveTab,
    toggleDrawerPinned,
  } = useDrawerState({
    sidebarAgentId,
    threadOpen: threadDrawerOpen,
    isMobile,
    agentIds: agentsLoaded ? agentIds : [],
    mobileDrawerOpen,
    setMobileLeftOpen,
    setMobileDrawerOpen,
  });

  const focusedAgentId = validatedSelectedAgentId;
  const focusedAgent = focusedAgentId
    ? (agents.find((agent) => agent.id === focusedAgentId) ?? null)
    : null;
  const activeTab: CenterTab = filesMatch
    ? "files"
    : changesMatch
      ? "changes"
      : "agent";

  const {
    splitState,
    isSplit: savedSplit,
    exitSplit,
    isDraggingTab,
    splitLeftRef,
    splitButtonRef,
    handleContentDragOver,
    handleContentDragLeave,
    handleContentDrop,
    handleDropOnZone,
    handleSplitLayoutChange,
  } = useCenterPaneLayout({
    focusedAgentId,
    isMobile,
    activeTab,
  });

  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const openPreview = useCallback(
    (target: PreviewTarget) => {
      setMobileLeftOpen(false);
      setMobileDrawerOpen(false);
      setPreview(target);
      navTo(agentRoute(target.agentId));
    },
    [navTo, setMobileLeftOpen, setMobileDrawerOpen]
  );

  // Only a click on a posted preview may load a frame. Keep its URL out of
  // shareable navigation state. A preview temporarily supersedes saved splits.
  const currentPreview = preview?.agentId === focusedAgentId ? preview : null;
  const isSplit = savedSplit && !currentPreview;
  useEffect(() => {
    if (currentPreview) setDrawerOpenState(false);
  }, [currentPreview, setDrawerOpenState]);

  // The focused agent's direct children, whose files the drawer groups
  // under it. Direct children only — the same family the server's
  // ownerAgentId reads allow — and live ones only, since this is the live
  // agent list; an archived child's files stay reachable from its history.
  const focusedSubAgents = useMemo(
    () =>
      focusedAgentId
        ? agents
            .filter((agent) => agent.parentAgentId === focusedAgentId)
            .map((agent) => ({
              id: agent.id,
              name: agent.name,
              status: agent.status,
              workspaceRoot:
                agent.workspacePath ?? agent.worktreePath ?? agent.cwd ?? null,
            }))
        : [],
    [agents, focusedAgentId]
  );
  const {
    files,
    visibleFiles,
    subAgentFiles,
    filesOwnerId,
    setFilesOwnerId,
    animatingFileKeys,
    unseenFileCount,
    lightboxFileId,
    lightboxCaption,
    lightboxIndex,
    lightboxFileIds,
    setLightboxFileId,
    openLightbox,
    drawerViewportRef,
    refreshFiles,
    filesState,
  } = useFiles(focusedAgentId, drawerPanelOpen, focusedSubAgents);

  const chatUnreadCount = useAgentChatUnread(focusedAgentId).unread;

  // The Inbox: open questions and forms, derived from the stream feed the
  // Chat tab holds. Its count shows on the closed sidebar's toggle so an
  // agent waiting on the user is visible without opening the sidebar.
  const inbox = useInbox(focusedAgentId);
  const inboxDisabledReason =
    focusedAgent && focusedAgent.status !== "running"
      ? "The agent is not running. Start it to answer."
      : null;
  const agentNameById = useCallback(
    (agentId: string) =>
      agents.find((agent) => agent.id === agentId)?.name ?? "Agent",
    [agents]
  );

  const changesVisible =
    (isSplit &&
      (splitState.left === "changes" || splitState.right === "changes")) ||
    (!isSplit && changesMatch);

  const { diffStats: focusedDiffStats } = useVisibleDiffStats(
    focusedAgentId ?? "",
    !!focusedAgentId,
    changesVisible
  );

  const uploadFile = useCallback(async (agentId: string, file: File) => {
    await uploadAgentFile(agentId, file);
  }, []);

  /**
   * Opens the Changes tab on a file, at a line when one is given. The
   * drawer's pages stay in the URL, so a finding opened from the drawer
   * is the one the diff scrolls to and expands.
   */
  const handleOpenPath = useCallback(
    (filePath: string, line: number | null) => {
      if (!focusedAgentId) return;
      const params = new URLSearchParams(window.location.search);
      params.set("file", filePath);
      if (line != null) params.set("line", String(line));
      else params.delete("line");
      navTo(`/agents/${focusedAgentId}/changes?${params.toString()}`, {
        replace: true,
      });
      if (isMobile) setMobileDrawerOpen(false);
    },
    [focusedAgentId, isMobile, navTo, setMobileDrawerOpen]
  );

  useEffect(() => {
    if (isMobile && taskPaneOpen) {
      setMobileLeftOpen(false);
      setMobileDrawerOpen(false);
    }
  }, [isMobile, taskPaneOpen, setMobileLeftOpen, setMobileDrawerOpen]);
  const navSidebarWidth = useNavSidebarWidth();
  const pinnedReserve = drawerPinnedReserve(leftOpen, navSidebarWidth);
  // Keep the global header visible in empty and newly archived agent states.
  // Navigation opens only through its explicit control.
  const closeDrawer = useCallback(() => {
    setDrawerOpenState(false);
  }, [setDrawerOpenState]);
  // Explicit sidebar opening replaces the thread rather than waiting beneath it.
  const setDrawerOpen = useCallback(
    (open: boolean) => {
      if (open) closeDrawerPages();
      setDrawerOpenState(open);
    },
    [closeDrawerPages, setDrawerOpenState]
  );

  /** Pushes a block's thread (or a review) onto the drawer; from the Inbox. */
  const handleOpenBlock = useCallback(
    (blockId: string) => {
      if (!focusedAgentId) return;
      openDrawerThread(blockId);
    },
    [focusedAgentId, openDrawerThread]
  );

  /** After a review is posted from the Changes tab, show it in the drawer. */
  const handleReviewPosted = useCallback(
    (blockId: string) => {
      if (!focusedAgentId) return;
      openDrawerThread(blockId);
    },
    [focusedAgentId, openDrawerThread]
  );

  useExpandedAgentSync(
    agents,
    validatedSelectedAgentId,
    expandedAgentId,
    setExpandedAgentId
  );

  const {
    openAgent,
    startAgent,
    stopAgent,
    deleteAgent,
    handleAgentCreated,
    closeAgentAndClearSelection,
  } = useAgentActions({
    routeAgentId,
    setExpandedAgentId,
    setCreateOpen,
    setRequestedCreateType,
    setLastUsedAgentType,
    refreshFiles,
  });

  const resolveCreateDefaultCwd = useCallback(
    (runnerId?: string): string => {
      if (!runnerId) return "";
      if (selectedAgent?.runnerId === runnerId) {
        const activeCwd = agentProjectRoot(selectedAgent);
        if (activeCwd) return activeCwd;
      }
      for (const agent of agents) {
        if (agent.runnerId !== runnerId) continue;
        const cwd = agentProjectRoot(agent);
        if (cwd) return cwd;
      }
      return "";
    },
    [agents, selectedAgent]
  );

  const openCreateDialog = useCallback((typeOverride?: AgentType) => {
    setRequestedCreateType(typeOverride ?? null);
    setCreateOpen(true);
  }, []);

  const {
    paletteOpen,
    setPaletteOpen,
    paletteActions,
    paletteGroups,
    launchTemplate,
    setLaunchTemplateId,
  } = useAgentHotkeys({
    agents,
    isMobile,
    sidebarAgentId,
    validatedSelectedAgentId,
    drawerOpen,
    setDrawerOpen,
    leftPanelOpen,
    handleSetLeftPanelOpen,
    openCreateDialog,
  });

  const borderForAgentState = useCallback((state: AgentVisualState): string => {
    if (state === "active") return "border-r-status-done";
    return "border-r-transparent";
  }, []);

  const mobileCloseAndAction = useCallback(
    <T extends unknown[]>(fn: (...args: T) => void) =>
      (...args: T) => {
        if (isMobile) setMobileLeftOpen(false);
        fn(...args);
      },
    [isMobile, setMobileLeftOpen]
  );

  const handleCreateOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setRequestedCreateType(null);
    }
    setCreateOpen(open);
  }, []);

  const filesVisible = isSplit
    ? splitState.left === "files" || splitState.right === "files"
    : filesMatch;
  const filesWorkspace =
    focusedAgent?.workspacePath ??
    focusedAgent?.worktreePath ??
    focusedAgent?.cwd ??
    null;
  const filesElement = filesVisible ? (
    <Suspense
      fallback={
        <LoadingSkeleton label="Loading files…" className="w-auto p-4" />
      }
    >
      <FilesPane
        key={`${focusedAgentId}:${filesWorkspace}`}
        agentId={focusedAgentId}
        workspace={filesWorkspace}
        onOpenBeside={() => handleDropOnZone("agent", "left")}
        isSplit={isSplit}
        isMobile={isMobile}
      />
    </Suspense>
  ) : null;

  const changesElement = changesVisible ? (
    <ChangesTab
      agentId={focusedAgentId}
      agent={focusedAgent}
      enabledAgentTypes={enabledAgentTypes}
      active={true}
      isMobile={isMobile}
      onReviewPosted={handleReviewPosted}
      agentNameById={agentNameById}
    />
  ) : null;

  // A URL naming an agent selects nothing until the agent list loads; the
  // pane waits for it rather than flashing "Select an agent".
  const routeAgentPending = Boolean(routeAgentId) && !agentsLoaded;
  const agentPaneVisible =
    !routeAgentPending &&
    (!isSplit
      ? centerTabResolved && !changesMatch && !filesMatch
      : splitState.left === "agent" || splitState.right === "agent");
  const agentPaneProps = {
    agentId: focusedAgentId,
    agent: focusedAgent,
    agents,
    openLightbox,
    onOpenPath: handleOpenPath,
    isMobile,
  };
  // Only in a split: the single-pane Agent pane is always rendered (hidden
  // under Changes) so its draft and scroll position survive a tab
  // switch.
  const splitAgentElement =
    isSplit && agentPaneVisible ? (
      <AgentPane {...agentPaneProps} active={true} header={false} />
    ) : null;
  const splitAgentHeaderAccessory =
    isSplit && agentPaneVisible ? (
      <div className="flex items-center gap-1">
        <PendingInputsButton key={focusedAgentId} agentId={focusedAgentId} />
        <BackgroundWorkButton
          key={`background-${focusedAgentId}`}
          agentId={focusedAgentId}
        />
        <ScheduledMessagesButton
          key={`schedules-${focusedAgentId}`}
          agentId={focusedAgentId}
        />
        <ChatFiltersButton />
      </div>
    ) : null;

  const view = (
    <div className="relative h-full min-h-0 overflow-hidden text-foreground">
      <div className="relative flex h-full min-h-0 min-w-0 overflow-hidden py-2">
        <NavigationSidebar
          isMobile={isMobile}
          leftOpen={leftOpen}
          mobileLeftOpen={mobileLeftOpen}
          setLeftOpen={setLeftOpen}
          setMobileLeftOpen={setMobileLeftOpen}
          setMobileDrawerOpen={setMobileDrawerOpen}
          pulsingNavItem={pulsingNavItem}
          triggerNavAnimation={triggerNavAnimation}
          activeSection="agents"
          onNavigate={onNavigateSection}
        >
          <AgentListContent
            agents={scopedAgents}
            selectedAgentId={validatedSelectedAgentId}
            expandedAgentId={expandedAgentId}
            overflowAgentId={overflowAgentId}
            onOpenCreateDialog={
              isMobile
                ? mobileCloseAndAction(openCreateDialog)
                : openCreateDialog
            }
            enabledAgentTypes={enabledAgentTypes}
            enabledIdes={enabledIdes}
            lastUsedAgentType={lastUsedAgentType}
            setOverflowAgentId={setOverflowAgentId}
            setDeleteTarget={setDeleteTarget}
            setDeleteConfirmOpen={
              isMobile
                ? mobileCloseAndAction(setDeleteConfirmOpen)
                : setDeleteConfirmOpen
            }
            setStopTarget={setStopTarget}
            setStopConfirmOpen={
              isMobile
                ? mobileCloseAndAction(setStopConfirmOpen)
                : setStopConfirmOpen
            }
            agentVisualState={agentVisualState}
            borderForAgentState={borderForAgentState}
            toggleAgentDetails={toggleAgentDetails}
            isFullAccessEnabled={isFullAccessEnabled}
            closeAgent={closeAgentAndClearSelection}
            openAgent={openAgent}
            startAgent={startAgent}
            connectedAgentId={validatedSelectedAgentId}
            onRequestClose={
              isMobile ? () => setMobileLeftOpen(false) : undefined
            }
            closeOnSessionAction={isMobile}
          />
        </NavigationSidebar>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className={cn(
              "grid flex-1 min-h-0 min-w-0",
              isMobile
                ? "grid-rows-[minmax(0,1fr)_auto]"
                : "grid-rows-[minmax(0,1fr)]"
            )}
          >
            <div
              className="relative flex h-full min-h-0 min-w-0 flex-col"
              data-agent-column={agentPaneVisible || undefined}
            >
              <AgentsViewHeader
                isMobile={isMobile}
                leftPanelOpen={leftPanelOpen}
                handleSetLeftPanelOpen={handleSetLeftPanelOpen}
                focusedAgentId={focusedAgentId}
                focusedAgentName={focusedAgent?.name ?? null}
                hasActiveAgent={hasActiveAgent}
                focusedDiffStats={focusedDiffStats}
                activeTab={activeTab}
                centerTabResolved={centerTabResolved}
                chatUnreadCount={chatUnreadCount}
                isSplit={isSplit}
                splitState={splitState}
                exitSplit={exitSplit}
                onTabChange={onTabChange}
                drawerPanelOpen={drawerPanelOpen}
                setDrawerOpen={setDrawerOpen}
                unseenFileCount={unseenFileCount}
                openInputCount={inbox.inputs.length}
              />
              <div
                id={CENTER_PANE_ID}
                role={isSplit ? undefined : "tabpanel"}
                aria-label={isSplit ? undefined : centerTabLabel(activeTab)}
                className="relative min-h-0 flex-1"
                onDragOver={handleContentDragOver}
                onDragLeave={handleContentDragLeave}
                onDrop={handleContentDrop}
              >
                {isSplit ? (
                  <CenterPaneSplit
                    splitState={splitState}
                    splitLeftRef={splitLeftRef}
                    splitButtonRef={splitButtonRef}
                    changesElement={changesElement}
                    filesElement={filesElement}
                    agentElement={splitAgentElement}
                    agentHeaderAccessory={splitAgentHeaderAccessory}
                    isMobile={isMobile}
                    onLayoutChange={handleSplitLayoutChange}
                    onExitSplit={exitSplit}
                  />
                ) : (
                  <>
                    <div
                      className={cn("h-full", !agentPaneVisible && "hidden")}
                    >
                      <AgentPane
                        {...agentPaneProps}
                        active={agentPaneVisible}
                        header={true}
                        preview={currentPreview}
                        onClosePreview={() => setPreview(null)}
                      />
                    </div>
                    <Routes>
                      <Route path="changes" element={changesElement} />
                      <Route path="files" element={filesElement} />
                    </Routes>
                  </>
                )}
                <SplitDropZones
                  visible={isDraggingTab && !isMobile}
                  onDrop={handleDropOnZone}
                />
              </div>
            </div>
          </div>
        </main>

        <div className="hidden shrink-0 md:flex">
          {!isMobile ? (
            <DrawerFrame
              open={threadDrawerOpen}
              pinned={drawerPinned}
              pinnedReserve={pinnedReserve}
              // Pinned or not, a thread is a visit: click away and it's gone.
              dismissable
              onClose={closeDrawerPages}
              onEscape={escapeThread}
              keepOpen={THREAD_KEEP_OPEN}
              testId="thread-drawer-wrapper"
            >
              <ThreadDrawer
                selectedAgentId={focusedAgentId}
                selectedAgentName={focusedAgent?.name ?? null}
                rootId={inbox.rootId}
                agentNameById={agentNameById}
                agent={focusedAgent}
                openLightbox={openLightbox}
                onOpenPath={handleOpenPath}
                isMobile={false}
              />
            </DrawerFrame>
          ) : null}
          {!isMobile ? (
            <Drawer
              drawerOpen={
                drawerOpen &&
                hasActiveAgent &&
                !threadDrawerOpen &&
                !taskPaneOpen
              }
              files={visibleFiles}
              selectedAgentId={focusedAgentId}
              selectedAgentName={focusedAgent?.name ?? null}
              subAgentFiles={subAgentFiles}
              ownFiles={files}
              filesState={filesState}
              filesOwnerId={filesOwnerId}
              onFilesOwnerChange={setFilesOwnerId}
              animatingFileKeys={animatingFileKeys}
              unseenFileCount={unseenFileCount}
              drawerViewportRef={drawerViewportRef}
              setDrawerOpen={setDrawerOpen}
              activeTab={drawerActiveTab}
              setActiveTab={setDrawerActiveTab}
              pinned={drawerPinned}
              onTogglePin={toggleDrawerPinned}
              pinnedReserve={pinnedReserve}
              openLightbox={openLightbox}
              onUploadFile={uploadFile}
              inbox={inbox}
              inboxDisabledReason={inboxDisabledReason}
              agentNameById={agentNameById}
              onOpenBlock={handleOpenBlock}
            />
          ) : null}
        </div>
      </div>

      {isMobile ? (
        <Sheet
          open={threadDrawerOpen}
          onOpenChange={(open) => {
            if (!open) closeDrawerPages();
          }}
          onEscape={escapeThread}
          label="Thread"
        >
          <ThreadDrawer
            selectedAgentId={focusedAgentId}
            selectedAgentName={focusedAgent?.name ?? null}
            rootId={inbox.rootId}
            agentNameById={agentNameById}
            agent={focusedAgent}
            openLightbox={openLightbox}
            onOpenPath={handleOpenPath}
            isMobile
          />
        </Sheet>
      ) : null}

      {isMobile ? (
        <Sheet
          open={mobileDrawerOpen}
          onOpenChange={(open) => {
            if (open) setMobileLeftOpen(false);
            setMobileDrawerOpen(open);
          }}
          label="Drawer"
        >
          <DrawerContent
            visible={mobileDrawerOpen && !threadDrawerOpen}
            files={visibleFiles}
            selectedAgentId={focusedAgentId}
            selectedAgentName={focusedAgent?.name ?? null}
            subAgentFiles={subAgentFiles}
            ownFiles={files}
            filesState={filesState}
            filesOwnerId={filesOwnerId}
            onFilesOwnerChange={setFilesOwnerId}
            animatingFileKeys={animatingFileKeys}
            unseenFileCount={unseenFileCount}
            drawerViewportRef={drawerViewportRef}
            activeTab={drawerActiveTab}
            setActiveTab={setDrawerActiveTab}
            openLightbox={openLightbox}
            onRequestClose={closeDrawer}
            onUploadFile={uploadFile}
            inbox={inbox}
            inboxDisabledReason={inboxDisabledReason}
            agentNameById={agentNameById}
            onOpenBlock={handleOpenBlock}
          />
        </Sheet>
      ) : null}

      <TaskModal agents={agents} isMobile={isMobile} />
      <AgentsViewDialogs
        paletteOpen={paletteOpen}
        setPaletteOpen={setPaletteOpen}
        paletteActions={paletteActions}
        paletteGroups={paletteGroups}
        launchTemplate={launchTemplate}
        setLaunchTemplateId={setLaunchTemplateId}
        enabledAgentTypes={enabledAgentTypes}
        createOpen={createOpen}
        initialAgentType={requestedCreateType ?? lastUsedAgentType}
        onCreateOpenChange={handleCreateOpenChange}
        resolveCreateDefaultCwd={resolveCreateDefaultCwd}
        onAgentCreated={handleAgentCreated}
        deleteConfirmOpen={deleteConfirmOpen}
        deleteTarget={deleteTarget}
        setDeleteConfirmOpen={setDeleteConfirmOpen}
        setDeleteTarget={setDeleteTarget}
        onDelete={deleteAgent}
        stopConfirmOpen={stopConfirmOpen}
        stopTarget={stopTarget}
        setStopConfirmOpen={setStopConfirmOpen}
        setStopTarget={setStopTarget}
        onStop={stopAgent}
        lightboxFileId={lightboxFileId}
        lightboxCaption={lightboxCaption}
        lightboxIndex={lightboxIndex}
        lightboxFileIds={lightboxFileIds}
        setLightboxFileId={setLightboxFileId}
      />
    </div>
  );
  return (
    <OpenPreview.Provider value={openPreview}>
      <ComposerActivityProvider agent={focusedAgent}>
        {view}
      </ComposerActivityProvider>
    </OpenPreview.Provider>
  );
}
