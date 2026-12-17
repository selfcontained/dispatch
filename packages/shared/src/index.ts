/**
 * Contracts both the API server and the web client have to agree on.
 *
 * Anything here is imported by `apps/server` and `apps/web` alike, so it must
 * stay dependency-free and runtime-free: no `node:` imports, no browser APIs.
 * Almost all of it is types; a value exported here lands in the browser bundle
 * and in the compiled server binary at once, so keep those to plain constants
 * that both sides genuinely have to agree on.
 */
export {
  AGENT_SPEEDS,
  AGENT_TYPES,
  CLI_AGENT_TYPES,
  isAgentType,
  isCliAgentType,
  sanitizeEnabledAgentTypes,
} from "./agent-types.js";
export {
  betaReleaseTag,
  compareReleaseTags,
  plainReleaseTag,
} from "./release-version.js";
export { compareLooseVersions } from "@dispatch/runner-protocol/version-order";
export type {
  AgentArchivePreview,
  AgentSpeed,
  AgentType,
  AgentWorktreeStatus,
  CliAgentType,
  Effort,
} from "./agent-types.js";
export type {
  AgentActivity,
  AgentGitContext,
  AgentIdentityRecord,
  AgentRecord,
  AgentRole,
  AgentStatus,
  ArchivePhase,
  SetupPhase,
  StreamedAgentRecord,
  WorktreeCleanupMode,
} from "./agent-record.js";
export {
  CHAT_ATTACHMENTS_MAX,
  CHAT_GALLERY_MAX_TILES,
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_QUESTION_OPTIONS_MAX,
  CHAT_REACTIONS_MAX,
  fileMedia,
  layoutAttachments,
  normalizeChatAttachment,
} from "./chat-types.js";
export type {
  ChatAnswer,
  ChatAnswerRequest,
  ChatAnswerResponse,
  ChatAttachment,
  ChatAttachmentGroup,
  ChatFileAttachment,
  ChatPreviewAttachment,
  FileMedia,
  ChatAuthorKind,
  ChatChangedEvent,
  ChatEntryEvent,
  ChatReadEvent,
  ChatFeedEntry,
  ChatFeedResponse,
  ChatFileEntry,
  ChatMessage,
  ChatMessageEntry,
  ChatMessageKind,
  ChatMessageOrigin,
  ChatQuestion,
  ChatQuestionOption,
  RoutingDiagnostic,
  RoutingPending,
  ChatTurnEntry,
  ChatTurnPlanEntry,
  ChatTurnPrompt,
  ChatTurnQuestionRef,
  ChatTurnStep,
  ChatTurnStepStatus,
  RuntimeChangedEvent,
  ChatReaction,
  ChatReactionRequest,
  ChatReactionResponse,
  ChatSendRequest,
  ChatSendResponse,
  ChatUnreadSummary,
  AgentReviewSummary,
  ChatUserAttachmentInput,
} from "./chat-types.js";
export {
  BLOCK_ATTACHMENTS_MAX,
  BLOCK_CANCEL_REASON_MAX_CHARS,
  BLOCK_FORM_FIELDS_MAX,
  BLOCK_KINDS,
  BLOCK_OPTION_LABEL_MAX_CHARS,
  BLOCK_OPTIONS_MAX,
  BLOCK_REACTIONS_MAX,
  BLOCK_REVIEW_FINDINGS_MAX,
  BLOCK_SECRET_NAME_PATTERN,
  BLOCK_SECRET_TTL_DEFAULT_SECONDS,
  BLOCK_SECRET_TTL_MAX_SECONDS,
  BLOCK_SECRET_VALUE_MAX_CHARS,
  BLOCK_TASKS_MAX,
  BLOCK_TEXT_MAX_CHARS,
  isUserInputBlock,
  isAskBlock,
  askReplyIds,
  isFailedParentInput,
  reviewFindings,
  reviewStatus,
} from "./block-types.js";
export type {
  Block,
  AskBlock,
  BlockSecretData,
  BlockSecretDeletionReason,
  BlockSecretState,
  StreamSecretRequest,
  AgentTurnResponse,
  BlockActor,
  BlockAuthor,
  BlockAuthorKind,
  BlockDelivery,
  BlockDeliveryState,
  BlockFindingData,
  BlockLaunchState,
  BlockReviewInput,
  BlockShows,
  BlockLaunchFailure,
  BlockStartup,
  BlockStartupStep,
  BlockBody,
  BlockCancellation,
  BlockFindingPatch,
  BlockFindingResolution,
  BlockFindingState,
  BlockFindingStatus,
  BlockExternalOrigin,
  BlockFormData,
  BlockFormField,
  BlockFormFieldType,
  BlockFormState,
  BlockKind,
  BlockLinkData,
  BlockOption,
  BlockOrigin,
  BlockQuestionData,
  BlockQuestionState,
  BlockReaction,
  BlockReviewData,
  BlockReviewSeverity,
  BlockReviewState,
  BlockReviewStatus,
  BlockRecipientData,
  BlockTaskData,
  BlockTaskStatus,
  BlockTasksData,
  BlockTextData,
  SharedMessagePresentation,
  BlockTasksState,
  StreamAnswerRequest,
  StreamAnswerResponse,
  StreamBlockEntry,
  StreamChangedEvent,
  StreamEntry,
  StreamEntryEvent,
  StreamFeedResponse,
  StreamPostRequest,
  StreamPostResponse,
  StreamReactionRequest,
  StreamReactionResponse,
  StreamReadEvent,
  StreamStateRequest,
  StreamSubmitRequest,
  StreamThreadReadResponse,
  StreamThreadResponse,
} from "./block-types.js";
export { DIFF_IMAGE_MAX_BYTES } from "./diff-types.js";
export type {
  DiffFile,
  DiffFileStatus,
  DiffImageInfo,
  DiffResponse,
  DiffStats,
  DiffTotals,
  FileDiffResponse,
} from "./diff-types.js";
export type {
  EngineActionEvent,
  EngineActionKind,
  EngineActionPhase,
  RunnerSnapshotKind,
  SharedUiEvent,
} from "./ui-event-types.js";
export {
  MAC_APP_UPDATE_ACTIONS,
  MAC_APP_UPDATE_PHASES,
  MAC_APP_UPDATE_STEPS,
  MAC_APP_UPDATE_RECOVERY_STEP,
} from "./mac-app-update-types.js";
export type {
  MacAppUpdateAction,
  MacAppUpdateRecovery,
  MacAppUpdatePhase,
  MacAppUpdateProgress,
  MacAppUpdateSnapshot,
  MacAppUpdateState,
} from "./mac-app-update-types.js";
export { CODEX_AUTO_RESET_LEAD_TIME_MINUTES } from "./usage-types.js";
export type {
  AgentConfigChoice,
  AgentConfigOption,
  AgentConfigResponse,
  AgentConfigUpdateRequest,
  AgentUsageResponse,
  CodexAutoResetLastAttempt,
  CodexAutoResetSettings,
  CodexAutoResetUpdateRequest,
  PlanCredits,
  PlanLimitResets,
  PlanSpend,
  PlanWindow,
  ProviderPlan,
  ProviderPlansResponse,
  TokenCounts,
} from "./usage-types.js";
export {
  USER_AVATAR_PRESETS,
  DEFAULT_USER_AVATAR,
  USER_AVATAR_MAX_BYTES,
  USER_AVATAR_SIZE,
} from "./user-avatar.js";
export type { UserAvatar, UserAvatarPreset } from "./user-avatar.js";

export type {
  AgentPermissionRequest,
  AgentPermissionsResponse,
} from "./permission-types.js";

export { sameConversation } from "./conversation-delivery.js";
export type {
  PromptConversation,
  AgentInputState,
} from "./conversation-delivery.js";

export { qualifyExternalMentions } from "./agent-mentions.js";

export type {
  ScheduledMessage,
  ScheduledMessageStatus,
  ScheduledMessageSummary,
} from "./scheduled-messages.js";
export type { ScheduledMessagePresentation } from "./scheduled-messages.js";

export { scheduledMessageCadence } from "./scheduled-messages.js";
export {
  AUTHENTICATION_REQUIRED,
  LOGIN_ENGINES,
  isLoginEngine,
} from "./engine-login-types.js";
export type {
  EngineAuthStatus,
  EngineLogin,
  EngineLoginEngine,
} from "./engine-login-types.js";
export type {
  McpTool,
  McpServer,
  McpInventory,
  AgentMcpInventoryResponse,
} from "./mcp-inventory-types.js";

export { taskAgentName } from "./agent-names.js";

export { INBOX_CHECKLISTS_MAX, isInboxChecklist } from "./inbox-checklists.js";
export {
  INBOX_RESOURCE_POSTS_MAX,
  INBOX_RESOURCES_MAX,
  isPullRequestUrl,
  resourcesOf,
  resourceKey,
  isInboxResource,
} from "./inbox-resources.js";
export type { InboxResource } from "./inbox-resources.js";
export { isPreviewId, previewOpenUrl } from "./preview-types.js";
export type {
  AgentPreviewResponse,
  PreviewBatchResponse,
  PreviewMetadata,
  PreviewSessionResponse,
  PreviewStatus,
  PreviewUiEvent,
  PreviewUnavailableStatus,
} from "./preview-types.js";

export type { AgentPullRequest, MergeRiskSummary } from "./pull-requests.js";

/** Maximum trimmed length for newly created task label names (UTF-16 units). */
export const TASK_LABEL_NAME_MAX_LENGTH = 16;

export type { BackgroundItem, BackgroundSnapshot } from "./background-work.js";
export type {
  DecisionMetrics,
  DecisionsMetricsResponse,
  MergeRiskMetrics,
} from "./decision-types.js";
export * from "./visualization-types.js";
export * from "./system-events.js";

export type { AttentionHistoryItem } from "./ui-event-types.js";
export {
  ATTENTION_PREVIEW_MAX,
  attentionPreview,
} from "./attention-preview.js";
export { usageLimitLabel, usageLimitResetIn } from "./usage-limit.js";
export { RUNNER_UPDATE_RESULT_REASONS } from "./runner-update-types.js";
export type {
  RunnerUpdateAction,
  RunnerUpdatePhaseView,
  RunnerUpdatePreparationReason,
  RunnerUpdateResultReason,
  RunnerUpdateResultState,
  RunnerUpdateView,
} from "./runner-update-types.js";

export * from "./runner-view.js";
