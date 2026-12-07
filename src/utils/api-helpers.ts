/**
 * API Helpers
 *
 * Low-level utilities for Komodo API interaction including client access,
 * cancellation checks, and error classification/wrapping.
 *
 * @module utils/api-helpers
 */

import { Types } from "komodo_client";
import type { KomodoClient, KomodoUserCredential } from "../client.js";
import {
  ClientNotConfiguredError,
  ApiError,
  ConnectionError,
  AuthenticationError,
  ConfirmationRequiredError,
  extractKomodoError,
} from "../errors/index.js";
import {
  OperationCancelledError,
  getCurrentToolContext,
  AuthorizationError,
  logAuditEvent,
  logger,
  elicitConfirmation,
} from "mcp-server-framework";
import { connectUserClient, getGlobalClient, servesAnonymousRequests } from "../client.js";
import { komodoIdentity, meetsPermissionLevel, canCreateResource, permissionLevelOf } from "../auth/komodo-identity.js";
import type { CreatableResourceType } from "../auth/komodo-identity.js";
import { config } from "../config/index.js";

// ============================================================================
// Error Code Sets
// ============================================================================

/** Connection-related Node.js error codes */
const CONNECTION_ERROR_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "ERR_NETWORK"]);

/** Timeout-related Node.js error codes */
const TIMEOUT_ERROR_CODES = new Set(["ECONNABORTED", "UND_ERR_CONNECT_TIMEOUT"]);

// ============================================================================
// Client Access
// ============================================================================

/** Where {@link clientForAuth} gets its clients from — injectable so the rule can be tested. */
export interface KomodoClientSources {
  /** The server's own `[komodo]` connection, or `null` while it is not connected. */
  readonly global: () => KomodoClient | null;
  /** Whether requests without authentication are served at all (stdio, or HTTP with auth off). */
  readonly servesAnonymous: () => boolean;
  /** A client for a user's own credential. */
  readonly user: (credential: KomodoUserCredential) => KomodoClient;
}

const LIVE_SOURCES: KomodoClientSources = {
  global: getGlobalClient,
  servesAnonymous: servesAnonymousRequests,
  user: connectUserClient,
};

/**
 * Decides which Komodo client a request may use, from its authentication alone.
 *
 * This is where the server's own `[komodo]` credentials are guarded. They serve a request in
 * exactly two cases, and no configuration adds a third:
 *
 * 1. the request is **anonymous** and the server runs in anonymous mode — stdio, or HTTP with
 *    authentication switched off (where the framework has already limited anonymous callers
 *    to read-only tools), or
 * 2. the request is authenticated as a **registered service client** (`[auth.clients]`),
 *    which the operator set up to act as that account.
 *
 * Every other authenticated request uses the credential of its own Komodo user. A request
 * that is authenticated but carries no Komodo identity gets no client at all — it is never
 * quietly served with the global credentials. Neither is an unauthenticated request while
 * authentication is on: none should get this far, and if one ever does, the global connection
 * that may exist for service clients is not for it.
 *
 * @param auth - The request's auth carrier (`ToolContext.auth`), or `undefined` when anonymous
 * @param sources - Client sources; defaults to the live connection layer
 * @throws {ClientNotConfiguredError} when no client is available for this request
 */
export function clientForAuth(
  auth: Parameters<typeof komodoIdentity.read>[0],
  sources: KomodoClientSources = LIVE_SOURCES,
): KomodoClient {
  const identity = komodoIdentity.read(auth);

  if (identity) {
    const { credential } = identity;
    if (credential.type !== "service") {
      // Authenticated Komodo user → a client scoped to their own credential.
      return sources.user(credential);
    }
    // A "service" credential only means something for a session that was established as a
    // registered service client; anything else claiming it is a bug, not a way in.
    if (identity.method !== "service-client") throw ClientNotConfiguredError.notConfigured();
    const client = sources.global();
    if (!client) throw ClientNotConfiguredError.notConnected();
    return client;
  }

  if (auth) {
    // Authenticated to the MCP server but no Komodo identity is bound. This should not
    // occur — every authentication path resolves a Komodo user — so treat it as a
    // misconfiguration rather than silently falling back to global creds.
    throw ClientNotConfiguredError.notConfigured();
  }

  // No authentication at all. Only anonymous mode (stdio / auth-disabled HTTP) answers such
  // a request, through the global service connection. With authentication on, the middleware
  // has authenticated everything that reaches a tool — this guard is what keeps the service
  // account out of reach should a request ever arrive without.
  if (!sources.servesAnonymous()) throw ClientNotConfiguredError.notConfigured();
  const client = sources.global();
  if (!client) throw ClientNotConfiguredError.notConfigured();
  return client;
}

/**
 * Returns the Komodo client for the current tool call, resolved by operating mode.
 *
 * Reads the current tool context's auth (via AsyncLocalStorage, set by the framework
 * before each handler runs) and applies {@link clientForAuth}.
 *
 * Synchronous by design (no `await` at the ~80 call sites): the per-user client is a thin,
 * stateless wrapper over the session's credential, and the global connection is already
 * established at startup.
 */
export function requireClient(): KomodoClient {
  return clientForAuth(getCurrentToolContext()?.auth);
}

// ============================================================================
// Core Version (cached read)
// ============================================================================

/** Short-TTL cache of the connected core's version string, keyed by base URL. */
interface CachedCoreVersion {
  readonly version: string;
  readonly expiresAt: number;
}
const coreVersionCache = new Map<string, CachedCoreVersion>();
const CORE_VERSION_TTL_MS = 60_000;
const CORE_VERSION_CACHE_MAX = 1_000;

/**
 * Read the current tool call's connected Komodo core version string, cached
 * briefly per base URL.
 *
 * Resolves its own client via {@link requireClient} — same as every other guard
 * in this module — so callers don't thread a `KomodoClient` through just for
 * this check. Version guards (see `requireMinimalVersion` in `./version.js`)
 * call this on every gated tool invocation, so the cache keeps that to at most
 * one `GetVersion` round-trip per core per minute. Keyed by URL (not client
 * instance), so per-user clients pointing at the same server share the cache;
 * the short TTL lets a core upgrade take effect without a restart.
 */
export async function readCoreVersion(): Promise<string> {
  const komodo = requireClient();
  const now = Date.now();
  const cached = coreVersionCache.get(komodo.url);
  if (cached && cached.expiresAt > now) return cached.version;

  const version = await wrapApiCall("checkCoreVersion", () => komodo.client.core_version());
  if (coreVersionCache.size >= CORE_VERSION_CACHE_MAX) coreVersionCache.clear();
  coreVersionCache.set(komodo.url, { version, expiresAt: now + CORE_VERSION_TTL_MS });
  return version;
}

// ============================================================================
// Per-Resource Authorization (fail-early)
// ============================================================================

/** Short-TTL cache of the current user's permission level per resource (avoids an extra call per tool). */
interface CachedPermission {
  readonly level: Types.PermissionLevel;
  readonly expiresAt: number;
}
const permissionCache = new Map<string, CachedPermission>();
const PERMISSION_CACHE_TTL_MS = 30_000;
const PERMISSION_CACHE_MAX = 5_000;

/**
 * Store a permission, evicting the oldest entry once the cache is full.
 *
 * FIFO rather than wiping the whole map: a flush would cost every signed-in user
 * a fresh `GetPermission` round-trip on their next tool call at the same moment —
 * one busy user could stall everyone else. `Map` preserves insertion order, so
 * the first key is the oldest.
 */
function cachePermission(key: string, entry: CachedPermission): void {
  if (permissionCache.size >= PERMISSION_CACHE_MAX && !permissionCache.has(key)) {
    const oldest = permissionCache.keys().next();
    if (!oldest.done) permissionCache.delete(oldest.value);
  }
  permissionCache.set(key, entry);
}

/** What Komodo calls a resource id (a Mongo ObjectId) — as opposed to the resource's name. */
const RESOURCE_ID = /^[0-9a-f]{24}$/i;

/** Komodo's list request per resource kind — the generic way to turn a resource name into its id. */
const LIST_REQUEST = {
  Swarm: "ListSwarms",
  Server: "ListServers",
  Stack: "ListStacks",
  Deployment: "ListDeployments",
  Build: "ListBuilds",
  Repo: "ListRepos",
  Procedure: "ListProcedures",
  Action: "ListActions",
  Builder: "ListBuilders",
  Alerter: "ListAlerters",
  ResourceSync: "ListResourceSyncs",
} as const satisfies Record<Exclude<Types.ResourceTarget["type"], "System">, Types.ReadRequest["type"]>;

/** The Komodo reads the permission pre-check needs — injectable so the rule can be tested. */
export interface PermissionReader {
  /** `GetPermission` for the calling user, in either of the forms Komodo answers with. */
  readonly getPermission: (
    target: Types.ResourceTarget,
  ) => Promise<Types.PermissionLevelAndSpecifics | Types.PermissionLevel>;
  /** The id of the resource called `name`, or `undefined` when the caller can see none by that name. */
  readonly findResourceId: (type: Types.ResourceTarget["type"], name: string) => Promise<string | undefined>;
}

/**
 * The calling user's permission level on `target`, as Komodo will enforce it on the real call.
 *
 * Tools take a resource by id or by name, but Komodo weighs a grant on one specific resource
 * only when it is asked by **id** — asked by name it reports the user's base level for the
 * resource kind. A name is therefore resolved to its id first. Without that, a user whose
 * access comes from a per-resource grant would be turned away from exactly the resources they
 * were given. A name the caller cannot see is passed on as it is: Komodo then answers with the
 * base level, or says that there is no such resource.
 *
 * @param reader - Komodo reads on behalf of the calling user
 * @param target - The resource, by id or name
 */
export async function effectivePermissionLevel(
  reader: PermissionReader,
  target: Types.ResourceTarget,
): Promise<Types.PermissionLevel> {
  const id = RESOURCE_ID.test(target.id)
    ? target.id
    : ((await reader.findResourceId(target.type, target.id)) ?? target.id);
  return permissionLevelOf(await reader.getPermission({ ...target, id }));
}

/** {@link PermissionReader} backed by the calling user's own Komodo client. */
function komodoPermissionReader(client: KomodoClient): PermissionReader {
  // One call signature for the eleven list requests — they all take a name filter and
  // return items that carry `id` and `name`.
  const listByName = client.client.read as unknown as (
    type: Types.ReadRequest["type"],
    params: { query: { names: string[] } },
  ) => Promise<ReadonlyArray<{ id: string; name: string }>>;

  return {
    getPermission: (target) =>
      wrapApiCall(`check permission on ${target.type} '${target.id}'`, () =>
        client.client.read("GetPermission", { target }),
      ),
    findResourceId: async (type, name) => {
      if (type === "System") return undefined;
      const matches = await wrapApiCall(`look up ${type} '${name}'`, () =>
        listByName(LIST_REQUEST[type], { query: { names: [name] } }),
      );
      return matches.find((resource) => resource.name === name)?.id;
    },
  };
}

/**
 * Record "what this call touched" on the `tool.call` audit entry.
 *
 * Independent of identity — the affected resource is a fact about the call, not
 * about whether it was per-user or global mode. Tools without a per-resource
 * permission target (tags, variables, API keys) call this directly so they still
 * show up in the audit trail.
 *
 * @param type - Komodo resource kind, or a domain label for non-resource objects
 * @param id - Resource id or name as the caller supplied it
 */
export function recordAffected(type: string, id: string, resolved?: { canonicalId: string; name: string }): void {
  getCurrentToolContext()?.recordAuditDetail({ affected: [{ type, id, ...resolved }] });
}

/**
 * Enforce that the caller is a Komodo admin, **before** the API call.
 *
 * For operations Komodo Core itself hard-gates to admins and that have no
 * per-resource permission target to check — currently the Variable writes
 * (`bin/core/src/api/write/variable.rs` rejects every non-admin). Turns an
 * opaque Komodo 403 into a clear, audited refusal.
 *
 * No-op for anonymous/global-connection requests, matching
 * {@link requireKomodoPermission}: there is no per-user identity, and the
 * service account's own rights govern.
 *
 * @param operation - Human-readable action for the error and audit entry, e.g. "manage Komodo Variables"
 */
export function requireKomodoAdmin(operation: string): void {
  const identity = komodoIdentity.read(getCurrentToolContext()?.auth);
  if (!identity || identity.isAdmin) return;

  logAuditEvent({
    category: "permission",
    action: "permission.denied",
    outcome: "denied",
    requestId: currentRequestId(),
    actor: { userId: identity.komodoUserId, username: identity.username },
    detail: { required: "admin", operation, phase: "pre-check" },
  });
  throw new AuthorizationError(`Only Komodo admins can ${operation}.`);
}

/**
 * Enforce, **before** the create call, that the caller may create `resourceType`.
 *
 * Delegates the policy to {@link canCreateResource}, which mirrors Komodo Core's
 * `user_can_create`. A `defer` verdict passes through untouched — Core owns the
 * rest of the decision (it depends on `disable_non_admin_create`, which the MCP
 * server cannot read), so this never rejects a create Komodo would allow.
 *
 * @param resourceType - The Komodo resource kind being created
 */
export function requireKomodoCreatePermission(resourceType: CreatableResourceType): void {
  const identity = komodoIdentity.read(getCurrentToolContext()?.auth);
  if (canCreateResource(identity, resourceType) !== "deny") return;

  logAuditEvent({
    category: "permission",
    action: "permission.denied",
    outcome: "denied",
    requestId: currentRequestId(),
    ...(identity && { actor: { userId: identity.komodoUserId, username: identity.username } }),
    target: `${resourceType}:<new>`,
    detail: { required: "create", resourceType, phase: "pre-check-create" },
  });
  throw new AuthorizationError(
    `Insufficient Komodo permission: creating a ${resourceType} requires admin rights in Komodo.`,
  );
}

/**
 * Enforce, **before** the actual API call, that the current authenticated user holds at
 * least `required` permission on `target` in Komodo. Throws a clear {@link AuthorizationError}
 * and writes a `permission.denied` audit entry when they don't.
 *
 * No-op for anonymous/global-connection requests (stdio / auth-disabled) — there is no
 * per-user identity to check; the global service account governs access in that mode.
 *
 * @param target - The Komodo resource (`{ type, id }`)
 * @param required - The minimum permission level the tool needs (Read / Execute / Write)
 * @param resolved - The supplied reference and the name observed while resolving the target ID
 */
export async function requireKomodoPermission(
  target: Types.ResourceTarget,
  required: Types.PermissionLevel,
  resolved?: { reference: string; name: string },
): Promise<void> {
  const resourceId = resolved?.reference ?? target.id;
  const auditIdentity = resolved && { canonicalId: target.id, name: resolved.name };
  recordAffected(target.type, resourceId, auditIdentity);

  const identity = komodoIdentity.read(getCurrentToolContext()?.auth);
  if (!identity) return; // anonymous / global mode — not per-user gated here

  const cacheKey = `${identity.komodoUserId}:${target.type}:${target.id}`;
  const now = Date.now();

  let level: Types.PermissionLevel;
  const cached = permissionCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    level = cached.level;
  } else {
    level = await effectivePermissionLevel(komodoPermissionReader(requireClient()), target);
    cachePermission(cacheKey, { level, expiresAt: now + PERMISSION_CACHE_TTL_MS });
  }

  if (!meetsPermissionLevel(level, required)) {
    logAuditEvent({
      category: "permission",
      action: "permission.denied",
      outcome: "denied",
      requestId: currentRequestId(),
      actor: { userId: identity.komodoUserId, username: identity.username },
      target: `${target.type}:${resourceId}`,
      detail: { required, have: level, phase: "pre-check", ...auditIdentity },
    });
    throw new AuthorizationError(
      `Insufficient Komodo permission: ${target.type} '${resourceId}' requires ${required}, but you have ${level}.`,
    );
  }
}

// ============================================================================
// Destructive-Action Confirmation (manual user approval via MCP elicitation)
// ============================================================================

/** Describes the destructive operation a confirmation prompt is asking about. */
export interface DestructiveConfirmationRequest {
  /** Verb shown to the user, e.g. "delete", "destroy", "run", "execute command on" */
  readonly action: string;
  /** Resource kind, e.g. "stack", "server", "resource sync" */
  readonly resourceType: string;
  /** Resource id or name the user should recognize */
  readonly resourceId: string;
  /** Identity observed during lookup, when the operation will use the resolved ID. */
  readonly resolved?: { canonicalId: string; name: string };
  /** Optional extra line (e.g. the shell command, or a cascade warning) */
  readonly detail?: string | undefined;
}

/**
 * Require, **before** the actual API call, that the human operator manually confirms a
 * destructive operation via the client's MCP elicitation UI (accept + confirm checkbox).
 *
 * Policy (config-driven):
 * - `MCP_CONFIRM_DESTRUCTIVE=false` → no-op (feature disabled).
 * - Prompt declined / cancelled / timed out → throws {@link ConfirmationRequiredError}
 *   and writes a `confirmation.declined` audit entry. Never falls open.
 * - Client cannot prompt (no elicitation capability, stateless mode):
 *   `MCP_CONFIRM_FALLBACK=deny` (default) → throws + `confirmation.unavailable` audit;
 *   `MCP_CONFIRM_FALLBACK=allow` → executes with a warning + `confirmation.bypassed` audit.
 *
 * Unlike {@link requireKomodoPermission} this also applies to anonymous/global-mode
 * requests — confirmation is about the human at the client, not the Komodo identity.
 */
export async function requireDestructiveConfirmation(req: DestructiveConfirmationRequest): Promise<void> {
  if (!config.MCP_CONFIRM_DESTRUCTIVE) return;

  const identity = komodoIdentity.read(getCurrentToolContext()?.auth);
  const actor = { ...(identity && { userId: identity.komodoUserId, username: identity.username }) };
  const target = `${req.resourceType}:${req.resourceId}`;

  const message = [
    `⚠️ ${capitalize(req.action)} ${req.resourceType} "${req.resourceId}"?`,
    ...(req.resolved ? [`Resolved resource: "${req.resolved.name}" (ID: ${req.resolved.canonicalId})`] : []),
    ...(req.detail ? [req.detail] : []),
    "This action is destructive and may not be reversible.",
  ].join("\n");

  const outcome = await elicitConfirmation({ message, timeoutMs: config.MCP_CONFIRM_TIMEOUT_MS });

  switch (outcome) {
    case "accepted":
      return; // the framework's tool.call audit records the executed call

    case "unsupported":
      if (config.MCP_CONFIRM_FALLBACK === "allow") {
        logger.warn(
          "Destructive action executed WITHOUT user confirmation (client lacks elicitation, MCP_CONFIRM_FALLBACK=allow): %s %s",
          req.action,
          target,
        );
        logAuditEvent({
          category: "confirmation",
          action: "confirmation.bypassed",
          outcome: "info",
          requestId: currentRequestId(),
          actor,
          target,
          detail: { action: req.action, reason: "client lacks elicitation support", ...req.resolved },
        });
        return;
      }
      logAuditEvent({
        category: "confirmation",
        action: "confirmation.unavailable",
        outcome: "denied",
        requestId: currentRequestId(),
        actor,
        target,
        detail: { action: req.action, fallback: config.MCP_CONFIRM_FALLBACK, ...req.resolved },
      });
      throw ConfirmationRequiredError.unavailable(req.action, req.resourceType, req.resourceId);

    case "declined":
    case "cancelled":
    case "timeout":
      logAuditEvent({
        category: "confirmation",
        action: "confirmation.declined",
        outcome: "denied",
        requestId: currentRequestId(),
        actor,
        target,
        detail: { action: req.action, outcome, ...req.resolved },
      });
      throw ConfirmationRequiredError.declined(req.action, req.resourceType, req.resourceId, outcome);
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The current tool call's request id (stringified), or `undefined` outside a tool context.
 * Used to correlate an action's permission/confirmation audit entries with its `tool.call` entry.
 */
function currentRequestId(): string | undefined {
  const id = getCurrentToolContext()?.requestId;
  return id === undefined ? undefined : String(id);
}

// ============================================================================
// Cancellation
// ============================================================================

/**
 * Checks if an operation was cancelled via AbortSignal.
 */
export function checkCancelled(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted) {
    throw new OperationCancelledError(operation);
  }
}

// ============================================================================
// API Call Wrapper
// ============================================================================

/**
 * Extracts the HTTP status code from a komodo_client plain-object rejection.
 * Returns undefined if the error is not a komodo_client response.
 */
function getKomodoStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null) {
    const status = (error as Record<string, unknown>).status;
    if (typeof status === "number") return status;
  }
  return undefined;
}

/**
 * Extracts a Node.js error code from an Error instance, including nested cause chains.
 * Node.js fetch wraps the real error (ECONNREFUSED, etc.) in error.cause.
 */
function getErrorCode(error: unknown): string | undefined {
  if (error instanceof Error) {
    const code = (error as Error & { code?: string }).code;
    if (code) return code;
    if (error.cause instanceof Error) {
      return (error.cause as Error & { code?: string }).code;
    }
  }
  return undefined;
}

/**
 * Detects a Komodo permission denial. Komodo returns these as HTTP 403, or — for several
 * resource checks — as HTTP 500 carrying a permission-related message.
 */
function isKomodoPermissionDenied(status: number, message: string): boolean {
  if (status === 403) return true;
  if (status >= 400) {
    return /does not have required permission|must have at least|permission denied|not authorized/i.test(message);
  }
  return false;
}

/**
 * Wraps an API call with error handling and cancellation support.
 *
 * Properly handles komodo_client rejections which are plain objects:
 * - HTTP errors: { status: 4xx|5xx, result: { error: "message", trace?: [...] } }
 * - Network errors: { status: 1, result: { error: "..." }, error: <Error> }
 */
export async function wrapApiCall<T>(operation: string, apiCall: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  checkCancelled(signal, operation);

  try {
    return await apiCall();
  } catch (error) {
    checkCancelled(signal, operation);

    // Already-typed errors pass through unchanged
    if (OperationCancelledError.isCancellation(error)) {
      throw new OperationCancelledError(operation);
    }
    if (error instanceof ApiError || error instanceof ConnectionError || error instanceof AuthenticationError) {
      throw error;
    }

    // komodo_client plain-object rejections
    const status = getKomodoStatus(error);
    if (status !== undefined) {
      const message = extractKomodoError(error);

      // Network failure (status === 1)
      if (status === 1) {
        throw ConnectionError.failed(operation, message);
      }
      // Authentication errors
      if (status === 401) {
        throw AuthenticationError.unauthorized();
      }
      // Permission denials — backstop for paths without a pre-check, list endpoints, or
      // group-permission cases. Komodo signals these as 403, or as 500 with a permission
      // message. Surface a clean MCP authorization error + audit entry instead of a raw 500.
      if (isKomodoPermissionDenied(status, message)) {
        const identity = komodoIdentity.read(getCurrentToolContext()?.auth);
        logAuditEvent({
          category: "permission",
          action: "permission.denied",
          outcome: "denied",
          actor: { ...(identity && { userId: identity.komodoUserId, username: identity.username }) },
          target: operation,
          detail: { status, phase: "backstop", message },
        });
        throw new AuthorizationError(`Komodo denied this operation — insufficient permissions: ${message}`);
      }
      // HTTP errors (4xx, 5xx)
      if (status >= 400) {
        throw ApiError.fromResponse(status, message);
      }
    }

    // Standard Error instances (e.g. from fetch or other Node.js APIs)
    if (error instanceof Error) {
      const code = getErrorCode(error);

      if (code && CONNECTION_ERROR_CODES.has(code)) {
        throw ConnectionError.failed(operation, `${code}: ${error.message}`);
      }
      if (code && TIMEOUT_ERROR_CODES.has(code)) {
        throw ConnectionError.timeout(operation);
      }
      if (error.message.includes("timeout") || error.name === "TimeoutError") {
        throw ConnectionError.timeout(operation);
      }

      throw ApiError.requestFailed(`${operation}: ${error.message}`);
    }

    throw ApiError.requestFailed(`${operation}: ${String(error)}`);
  }
}
