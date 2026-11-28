/**
 * Komodo MCP Server
 *
 * Creates and starts the MCP server with all Komodo tools auto-registered. Loaded by the entry
 * point (`index.ts`), which reports a start that fails on its settings.
 */

// Must be first import — polyfills localStorage for mogh_auth_client (Node.js)
import "./utils/polyfills.js";

import {
  createServer,
  logger,
  logAuditEvent,
  getFrameworkConfig,
  deriveServerBaseUrl,
  resolveAuthConfig,
  configureDynamicResourceRegistry,
  configureLoggerFromEnv,
  defineDynamicResourceTemplate,
  globalToolRegistry,
  iconFromFile,
} from "mcp-server-framework";
import type { AuthOptions, ScrubToolResultsConfig } from "mcp-server-framework";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  SERVER_NAME,
  SERVER_VERSION,
  registerKomodoConfigSection,
  config,
  getKomodoCredentials,
  resolveKomodoConfig,
  ToolScopes,
  ToolCategories,
  buildToolFilter,
} from "./config/index.js";
import { configureKomodoConnections, stopKomodoConnections, resolveAuth } from "./client.js";
import { createKomodoAuth } from "./auth/setup.js";
import { resolveScrubOptions } from "./utils/redact.js";

// Side-effect imports — register all tools in the global registry
import "./tools/index.js";

// MCP server icon — read once at startup relative to this compiled module's own
// location (mirrors resolveVersion()'s import.meta.url pattern), so it resolves
// correctly both locally and in the Docker image, where only build/ exists.
const komodoIcon = iconFromFile(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "auth/assets/favicon.svg"),
  "image/svg+xml",
);

// Register [komodo] config file section before server init
registerKomodoConfigSection();

// Apply the logger config up front so bootstrap logging (auth setup, resource
// registry) is formatted consistently — createServer() reapplies it later. Without
// this, anything logged before createServer() uses the bare default format.
configureLoggerFromEnv({ name: SERVER_NAME, version: SERVER_VERSION });

// Resolve config as env > file > default now that the sections are registered. MUST run
// before any file-backed knob is read below (scrubOptions, resource registry, tool filter).
resolveKomodoConfig();

// Central secret redaction (issue #160): one POLICY (utils/redact.ts), one
// framework implementation, applied at every choke point — the tool-result
// boundary (createServer.scrubToolResults), offloaded-resource registration
// (DynamicResourceRegistry.scrub), and forwarded log notifications.
// Composed as framework base (MCP_SCRUB_*) ← Komodo extension (MCP_SECRET_SCRUB_*);
// resolved ONCE here so both choke points below get byte-identical policy.
const scrubOptions: ScrubToolResultsConfig = resolveScrubOptions();

// Configure ephemeral resource registry and register the canonical template
configureDynamicResourceRegistry({
  uriScheme: "ephemeral",
  maxEntries: config.MCP_RESOURCE_MAX_ENTRIES,
  scrub: scrubOptions,
});
defineDynamicResourceTemplate();

// ============================================================================
// MCP authentication resolution (operating-mode aware)
// ============================================================================

// Authentication applies only to HTTP transports; stdio has no HTTP layer to authenticate
// against and always runs anonymously against the global Komodo connection.
const transportMode = getFrameworkConfig().MCP_TRANSPORT;
const httpMode = transportMode !== "stdio";

// deriveServerBaseUrl() triggers framework config init (reads config.toml) and MUST run
// before getKomodoCredentials() so config.toml values are available.
const mcpServerUrl = deriveServerBaseUrl();

const startupCreds = getKomodoCredentials();
const komodoUrl = startupCreds.url;
// ownLogin: Komodo always offers a way to sign in whenever KOMODO_URL is set (username/password
// and API key), so "zero providers" doesn't mean "no way to log in" (the framework refuses to
// start auth without one). Without KOMODO_URL that login cannot work; the server then fails closed.
// Auth defaults ON; set MCP_AUTH_ENABLED=false or [auth].enabled=false to opt out.
// Identity providers configured under [auth.providers.*] / MCP_AUTH_OIDC_* are offered on the
// login page when Komodo Core can take such a sign-in over (see auth/sso.ts); otherwise the
// server says so at start-up and accounts that sign in to Komodo via SSO use an API key.
const authResolved = resolveAuthConfig({ ownLogin: true });
const authActive = httpMode && authResolved.enabled;

/** Fail-closed provider: server starts but every /mcp request is rejected (no token verifies). */
const denyAllAuth: AuthOptions = {
  enabled: true,
  provider: {
    verifyAccessToken: () => Promise.reject(new Error("authentication is unavailable (server misconfigured)")),
  },
};

let authConfig: AuthOptions | undefined;
/** Registered service clients act through the global Komodo connection, so it must exist for them. */
let serviceClients = false;

if (authActive) {
  if (!komodoUrl) {
    logger.error(
      "SECURITY: authentication is enabled but KOMODO_URL is not configured — failing closed (all requests rejected)",
    );
    logAuditEvent({
      category: "config",
      action: "auth_misconfigured",
      outcome: "denied",
      detail: { reason: "missing_komodo_url" },
    });
    authConfig = denyAllAuth;
  } else {
    try {
      // Every way of signing in — login page (password / API key), OAuth client credentials,
      // and the opt-in API-key headers — resolves to a Komodo user. See auth/setup.ts.
      const setup = await createKomodoAuth({
        komodoUrl,
        serverUrl: mcpServerUrl,
        config: authResolved,
        serviceAccountConfigured: resolveAuth(startupCreds) !== null,
      });
      authConfig = setup.auth;
      serviceClients = setup.serviceClients;
    } catch (err) {
      logger.error(
        "SECURITY: authentication setup failed — failing closed (all requests rejected): %s",
        err instanceof Error ? err.message : String(err),
      );
      logAuditEvent({
        category: "config",
        action: "auth_init_failed",
        outcome: "denied",
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      authConfig = denyAllAuth;
    }
  }
}

// ============================================================================
// Server Instance
// ============================================================================

// Anonymous mode (stdio, or HTTP with auth disabled) serves via the global Komodo
// connection; authenticated HTTP resolves a client from each request's own credential.
const anonymousMode = !authConfig;

// Open network deployment (http OR https, no per-user auth) ⇒ READ-ONLY, as an invariant.
// Anonymous requests are granted only the READ scope, so the framework hides and rejects
// every write/operate/exec/delete tool (komodo:operate / komodo:admin). This bounds the blast
// radius of a misconfigured open server to reads; the only way to get write access over the
// network is to authenticate. There is no setting that lifts this: a caller who presents no
// credential never writes. stdio (httpMode === false) is local & trusted ⇒ unrestricted.
const anonymousScopes = httpMode && anonymousMode ? [ToolScopes.READ] : undefined;

// Security notice: an open network server backed by shared global credentials is now read-only.
// Not applicable to stdio (one local user).
if (anonymousScopes && resolveAuth(startupCreds) !== null) {
  logger.warn(
    "SECURITY: MCP authentication is disabled — this %s server is READ-ONLY. Write, exec and delete tools are " +
      "hidden and rejected for anonymous callers; reads act as the shared global identity. Enable [auth] for " +
      "per-user write access.",
    transportMode,
  );
  logAuditEvent({
    category: "config",
    action: "restricted_anonymous",
    outcome: "info",
    detail: { transport: transportMode, grantedScopes: [ToolScopes.READ] },
  });
}

// ============================================================================
// Operator tool-surface filter (context/token pruning)
// ============================================================================

// Purely SUBTRACTIVE: these only remove tools from registration (absent from tools/list,
// not callable). They never expose more and never bypass the security scope-gating above —
// read-only anonymous mode still applies to whatever tools remain. A name the filter does not
// know stops the start (see config/tool-filter.ts); the known tools are all registered by now,
// through the side-effect import of ./tools/index.js above.
const toolFilter = buildToolFilter(
  {
    allowedCategories: config.MCP_TOOLS_ALLOWED_CATEGORIES,
    excludedCategories: config.MCP_TOOLS_EXCLUDED_CATEGORIES,
    excludedTools: config.MCP_TOOLS_EXCLUDED_TOOLS,
  },
  {
    categories: Object.values(ToolCategories),
    tools: globalToolRegistry.getAll().map((tool) => tool.name),
  },
);

if (toolFilter) {
  logAuditEvent({
    category: "config",
    action: "tool_surface_filtered",
    outcome: "info",
    detail: { ...toolFilter.applied },
  });
}

const { start } = createServer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
  title: "Komodo MCP Server",
  icons: [komodoIcon],

  capabilities: {
    tools: { listChanged: true },
    logging: true,
  },

  // Central tool-result secret redaction (issue #160) — same config as the
  // dynamic-resource registry above.
  scrubToolResults: scrubOptions,

  // Open network deployment ⇒ read-only: anonymous callers get only the READ scope,
  // so operate/exec/delete tools are hidden from tools/list and rejected on call.
  ...(anonymousScopes && { anonymousScopes }),

  // Operator tool-surface pruning (context/token) — subtractive, never bypasses scope gating.
  ...(toolFilter && { filterTools: toolFilter.keep }),

  ...(authConfig && { auth: authConfig }),

  lifecycle: {
    onStarting: () => configureKomodoConnections({ anonymousMode, serviceClients }),
    onStopping: () => {
      stopKomodoConnections();
    },
  },

  health: {
    readinessCheck: () => true,
    serviceLabel: "komodo",
  },

  shutdown: {
    timeoutMs: 10_000,
    forceExitOnTimeout: true,
    signals: ["SIGINT", "SIGTERM"],
  },
});

// ============================================================================
// Start
// ============================================================================

start().catch((error: unknown) => {
  logger.error("Failed to start Komodo MCP Server: %s", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
