/**
 * Utilities Module
 *
 * Consolidated utilities for the Komodo MCP Server:
 * - API helpers: client access, cancellation, error wrapping
 * - Polling: execute-and-poll workflow with progress reporting
 * - Response formatting: Markdown formatter for state-change tools without
 *   an `output` schema (`*_create`, `*_update`, `*_delete`)
 * - Markdown renderers: compact `TextContent` views for typed tools that
 *   emit `structuredContent` via the framework's `structured()` helper
 *
 * @module utils
 */

// --- API Helpers ---
export {
  requireClient,
  requireKomodoPermission,
  requireKomodoAdmin,
  requireKomodoCreatePermission,
  recordAffected,
  requireDestructiveConfirmation,
  readCoreVersion,
  checkCancelled,
  wrapApiCall,
  type DestructiveConfirmationRequest,
} from "./api-helpers.js";

// --- Version Compatibility ---
export {
  KOMODO_MINIMAL_API_VERSION,
  parseVersion,
  compareVersions,
  isVersionGreater,
  requireMinimalVersion,
  type Version,
} from "./version.js";

// --- Secret Redaction (declarative Komodo policy; the framework implements it) ---
export {
  REDACTED,
  KOMODO_SCRUB_ALLOW_KEYS,
  KOMODO_SCRUB_RULES,
  resolveRedactionSwitch,
  isSecretRedactionEnabled,
  resolveScrubOptions,
} from "./redact.js";

// --- Resource Links (ephemeral session-bound payloads) ---
export { tryRegisterResource } from "./resource-link.js";
export type { ResourceCategory, ResourceLinkContext, RegisterResourceOptions } from "./resource-link.js";

// --- Polling ---
export { extractUpdateId, wrapExecuteAndPoll, buildActionResult } from "./polling.js";
export { deadline, isDeadlineReason, type Deadline } from "./deadline.js";
export type { ActionResult } from "./polling.js";

// --- Pagination (client-side cursor-based slicing) ---
export { paginate, encodeCursor, decodeCursor, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, LIST_ALL } from "./pagination.js";
export type { PageEnvelope, PaginateResult } from "./pagination.js";

// --- Response Formatting ---
export {
  formatActionResponse,
  buildApplyResult,
  summarizeResource,
  buildDeleteResult,
  buildInfoResult,
  komodoObject,
  type ActionType,
  type ResourceType,
  type ActionResponseOptions,
} from "./response-formatter.js";

// --- Markdown Renderers (typed tools) ---
export {
  renderContainerList,
  renderContainerInspect,
  renderContainerLogs,
  renderContainerSearchLogs,
  renderServerList,
  renderServerInfo,
  renderServerStats,
  renderBuildList,
  renderBuildInfo,
  renderBuildLogs,
  renderRepoList,
  renderRepoInfo,
  renderProcedureList,
  renderProcedureInfo,
  renderActionList,
  renderActionInfo,
  renderAlerterList,
  renderAlerterInfo,
  renderSwarmList,
  renderSwarmInfo,
  renderSwarmNodesList,
  renderSwarmServicesList,
  renderDeploymentList,
  renderDeploymentInfo,
  renderStackList,
  renderStackInfo,
  renderActionResult,
  renderExecResult,
  renderApiKeyList,
  renderApiKeyCreated,
  renderHealthCheck,
  renderVariableList,
  renderVariableInfo,
  renderResourceSyncList,
  renderResourceSyncInfo,
  renderUpdateList,
  renderUpdateInfo,
  renderImageList,
  renderImageInspect,
  renderImageHistory,
  renderNetworkList,
  renderNetworkInspect,
  renderVolumeList,
  renderVolumeInspect,
  renderBuilderList,
  renderBuilderInfo,
  renderTagList,
  renderTagInfo,
  renderTomlExport,
  jsonBlock,
} from "./markdown.js";
