/**
 * Polling Utilities
 *
 * Execute-and-poll workflow for long-running Komodo operations.
 * Provides cancellation via AbortSignal, progress reporting,
 * and timeout enforcement on top of `komodo_client.execute()`.
 *
 * @module utils/polling
 */

import { setTimeout as sleep } from "node:timers/promises";
import { Types } from "komodo_client";
import type { ProgressData, ProgressReporter } from "mcp-server-framework";
import { AuthorizationError, OperationCancelledError, getCurrentToolContext } from "mcp-server-framework";
import type { KomodoClient } from "../client.js";
import { ApiError, AuthenticationError, ConnectionError } from "../errors/index.js";
import { requireClient, checkCancelled, wrapApiCall } from "./api-helpers.js";
import { deadline } from "./deadline.js";

type Update = Types.Update;

// ============================================================================
// Polling Constants
// ============================================================================

/** Interval between status polls (ms) */
const POLL_INTERVAL_MS = 1_000;

/** Maximum time to wait for an operation to complete (30 minutes) */
const POLL_MAX_DURATION_MS = 1_800_000;

/** Interval between progress reports to the MCP client (ms) */
const POLL_PROGRESS_INTERVAL_MS = 5_000;

// ============================================================================
// Update Helpers
// ============================================================================

/**
 * Extract the MongoDB ObjectId string from a Komodo Update object.
 */
export function extractUpdateId(update: { _id?: { $oid?: string } }): string {
  return update._id?.$oid || "unknown";
}

// ============================================================================
// Polling
// ============================================================================

/**
 * Polls a Komodo update until its status reaches `Complete`.
 *
 * Komodo updates follow the lifecycle `Queued → InProgress → Complete`.
 * During `InProgress`, the backend appends log entries to `update.logs[]`
 * via `update_update()` — each entry represents a completed stage
 * (e.g. "Deploy Container", "Clone Repo", "Diff compose files").
 *
 * Progress is reported based on these **real operation stages**:
 * - New stages are reported immediately when detected
 * - Between stages, a heartbeat is sent every {@link POLL_PROGRESS_INTERVAL_MS}
 * - Progress is **indeterminate** (no `total`) because stage count varies
 *   per operation (typically 1–8) and is not known upfront
 *
 * @param client     - Komodo API client
 * @param updateId   - The `_id.$oid` of the Update returned by `execute()`
 * @param operation  - Human-readable operation name (for progress messages)
 * @param startTime  - When the workflow started, for progress messages
 * @param signal     - Workflow deadline and caller cancellation
 * @param checkWorkflow - Check cancellation and elapsed time before continuing
 * @param reportProgress - Best-effort progress reporter
 * @returns The final Update with `status === "Complete"`
 */
async function pollUntilComplete(
  client: KomodoClient,
  updateId: string,
  operation: string,
  startTime: number,
  signal: AbortSignal,
  checkWorkflow: () => void,
  reportProgress: (progress: ProgressData) => Promise<void>,
): Promise<Update> {
  let lastProgressTime = 0;
  let lastStageCount = 0;

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- intentional polling loop, exits via return or throw
  while (true) {
    await sleep(POLL_INTERVAL_MS, undefined, { signal });
    checkWorkflow();

    const update = await wrapApiCall(`${operation} (poll)`, () =>
      client.client.read("GetUpdate", { id: updateId }, { signal }),
    );
    if (update.status === Types.UpdateStatus.Complete) return update;
    checkWorkflow();

    const elapsed = performance.now() - startTime;
    const logs = update.logs;
    const stageCount = logs.length;
    const elapsedSec = Math.round(elapsed / 1000);

    if (stageCount > lastStageCount) {
      lastStageCount = stageCount;
      lastProgressTime = elapsed;
      const latestStage = logs[stageCount - 1]?.stage ?? "processing";
      void reportProgress({
        progress: stageCount,
        message: `${operation}: ${latestStage} (${elapsedSec}s)`,
      });
    } else if (elapsed - lastProgressTime >= POLL_PROGRESS_INTERVAL_MS) {
      lastProgressTime = elapsed;
      void reportProgress({
        progress: stageCount,
        message: `${operation}: in progress (${elapsedSec}s)`,
      });
    }
  }
}

/**
 * Executes a Komodo action and polls until the operation completes.
 *
 * Replaces the direct use of `komodo_client.execute_and_poll()` to add:
 * - Cancellation via AbortSignal: it ends the wait at once. What Komodo already accepted keeps
 *   running — stopping it is the tool's `cancel` action, where Komodo has one.
 * - Progress reporting to the MCP client
 * - One deadline from submission through completion, in addition to the per-request deadline
 *
 * For instant operations (status already `Complete` after `execute()`),
 * the polling loop is skipped entirely.
 */
export async function wrapExecuteAndPoll(
  operation: string,
  executeCall: (signal: AbortSignal) => Promise<Update>,
  signal?: AbortSignal,
  reportProgress?: ProgressReporter,
): Promise<Update> {
  const context = getCurrentToolContext();
  const callerSignal = signal ?? context?.abortSignal;
  checkCancelled(callerSignal, operation);

  const client = requireClient();
  const startTime = performance.now();
  const deadlineAt = startTime + POLL_MAX_DURATION_MS;
  const limit = deadline(POLL_MAX_DURATION_MS);
  const workflowSignal = callerSignal ? AbortSignal.any([callerSignal, limit.signal]) : limit.signal;
  const checkWorkflow = () => {
    checkCancelled(workflowSignal, operation);
    if (performance.now() >= deadlineAt) throw new DOMException("The workflow deadline passed", "TimeoutError");
  };
  let update: Update | undefined;
  let updateId: string | undefined;
  let submissionStarted = false;
  let progressPending = false;
  const sendProgress = async (data: ProgressData): Promise<void> => {
    if (!reportProgress || progressPending || workflowSignal.aborted) return;
    progressPending = true;
    try {
      await reportProgress(data);
    } catch {
      // Best effort: a stalled or failed transport must not hold or fail the workflow.
    } finally {
      progressPending = false;
    }
  };

  try {
    // Check at the workflow boundary and pass the signal to the transport. This
    // lets wrapApiCall classify an HTTP refusal even if reading its body was aborted.
    checkWorkflow();
    submissionStarted = true;
    update = await wrapApiCall(operation, () => executeCall(workflowSignal));
    updateId = update._id?.$oid || undefined;
    const needsPolling = update.status !== Types.UpdateStatus.Complete;
    if (needsPolling) {
      context?.recordAuditDetail({ effect: { updateId, status: update.status } });
      checkWorkflow();
      if (!updateId) throw ApiError.invalidResponse("The operation returned no update ID");
      update = await pollUntilComplete(
        client,
        updateId,
        operation,
        startTime,
        workflowSignal,
        checkWorkflow,
        sendProgress,
      );
    }
    context?.recordAuditDetail({ effect: { updateId, status: update.status, success: update.success } });
    checkWorkflow();
    if (needsPolling) {
      const stageCount = update.logs.length;
      void sendProgress({
        progress: stageCount,
        total: stageCount || 1,
        message: `${operation}: complete (${Math.round((performance.now() - startTime) / 1000)}s)`,
      });
    }
    checkWorkflow();
    return update;
  } catch (error) {
    const recoveryHint = updateId
      ? `Komodo update ${updateId} ${update?.status === Types.UpdateStatus.Complete ? "completed" : "may still be running"}. Check komodo_update_info with id "${updateId}" before retrying.`
      : "Check komodo_update_list before retrying.";
    // A definitive refusal takes precedence. For interruptions, the composed
    // signal preserves the first caller/workflow abort. If its timer has not run
    // yet, elapsed workflow time takes precedence over an ordinary request failure.
    if (error instanceof AuthenticationError || error instanceof AuthorizationError) {
      if (!updateId) throw error;
      const Refusal = error instanceof AuthenticationError ? AuthenticationError : AuthorizationError;
      throw new Refusal(`${error.message}. ${recoveryHint}`, {
        recoveryHint,
        context: { ...error.context, updateId },
        cause: error,
      });
    }
    const expired = workflowSignal.aborted
      ? limit.signal.aborted && workflowSignal.reason === limit.signal.reason
      : performance.now() >= deadlineAt;
    const cancelled = workflowSignal.aborted || OperationCancelledError.isCancellation(error);
    const apiError = error instanceof ApiError ? error : undefined;
    const uncertainSubmission =
      submissionStarted &&
      !update &&
      (expired ||
        cancelled ||
        error instanceof ConnectionError ||
        (apiError &&
          (apiError.apiStatusCode === undefined || apiError.apiStatusCode === 408 || apiError.apiStatusCode >= 500)));
    if (uncertainSubmission) context?.recordAuditDetail({ effect: { submission: "unknown" } });

    const recovery = !submissionStarted
      ? "No request was submitted."
      : uncertainSubmission
        ? `The submission outcome in Komodo is unknown. ${recoveryHint}`
        : recoveryHint;
    const options = { recoveryHint: recovery, context: { updateId } };
    if (expired) throw new ApiError(`${operation}: 30-minute workflow deadline exceeded. ${recovery}`, options);
    if (cancelled)
      throw new OperationCancelledError(`${operation}: local wait cancelled. ${recovery}`, undefined, options);
    if (error instanceof ConnectionError) {
      throw new ConnectionError(`${error.message}. ${recovery}`, error.target, {
        ...options,
        cause: error,
      });
    }
    if (apiError && (update || uncertainSubmission)) {
      throw new ApiError(`${apiError.message}. ${recovery}`, {
        ...options,
        cause: apiError,
        statusCode: apiError.statusCode,
        apiStatusCode: apiError.apiStatusCode,
        endpoint: apiError.endpoint,
      });
    }
    throw error;
  } finally {
    limit.clear();
  }
}

// ============================================================================
// Action Result Payload
// ============================================================================

/**
 * Typed `actionResultSchema`-shaped payload built from a completed Update.
 */
export interface ActionResult {
  readonly success: boolean;
  readonly status: string;
  readonly action: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly server?: string;
  readonly version?: string;
  readonly [key: string]: unknown;
}

export function buildActionResult(
  update: Update,
  action: string,
  resourceType: string,
  resourceId: string,
  serverName?: string,
): ActionResult {
  const version = update.version
    ? `${update.version.major}.${update.version.minor}.${update.version.patch}`
    : undefined;

  return {
    success: update.success,
    status: update.status,
    action,
    resource_type: resourceType,
    resource_id: resourceId,
    ...(serverName !== undefined ? { server: serverName } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}
