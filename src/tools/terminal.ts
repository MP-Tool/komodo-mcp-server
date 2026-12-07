/**
 * Terminal Execution Tool
 *
 * Consolidated `komodo_exec` tool: runs a shell command on a Komodo server, or in a container,
 * deployment or stack service, through Komodo's terminal API (`/terminal/execute`). All four
 * targets take the same path.
 *
 * Every call runs in a terminal of its own, unless it names one (server only). The terminal is
 * created first and the command then runs in it without `init`, so a request that reaches Komodo
 * late cannot bring a removed terminal back. Afterwards the tool attempts to remove the terminal,
 * including after a timeout, a cancellation or an error. With one shared terminal per server and
 * per container, a command that hung blocked every later call, and one session could read another's output (#229).
 * A named terminal keeps its working directory and variables across the calls that name it.
 *
 * Each command ends after {@link TERMINAL_TIMEOUT_MS}, or when the call is cancelled: both end the
 * stream of its output, even while it prints nothing.
 *
 * @module tools/terminal
 */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { defineTool, getCurrentToolContext, logger as baseLogger, structured } from "mcp-server-framework";
import type { ProgressReporter } from "mcp-server-framework";
import { Types } from "komodo_client";
import { KomodoRequestError, type KomodoApi } from "../client.js";
import { ToolCategories, ToolScopes } from "../config/index.js";
import { ApiError, ValidationError } from "../errors/index.js";
import { execInputSchema, execOutputSchema } from "./schemas/index.js";
import {
  requireClient,
  requireKomodoPermission,
  recordAffected,
  requireDestructiveConfirmation,
  requireMinimalVersion,
  readCoreVersion,
  KOMODO_MINIMAL_API_VERSION,
  wrapApiCall,
  checkCancelled,
  deadline,
  renderExecResult,
} from "../utils/index.js";

const logger = baseLogger.child({ component: "terminal" });

// ============================================================================
// Constants
// ============================================================================

/** Maximum output length returned to the client (characters) */
const MAX_OUTPUT_LENGTH = 50_000;

/** Maximum time a command may take (5 minutes) */
const TERMINAL_TIMEOUT_MS = 300_000;

/** Report progress every N lines of output */
const PROGRESS_INTERVAL = 50;

/** Estimated total lines based on max output capacity (for progress reporting) */
const ESTIMATED_TOTAL_LINES = Math.ceil(MAX_OUTPUT_LENGTH / 80);

/** Sentinel prefix emitted by Komodo to signal exit code*/
const EXIT_CODE_PREFIX = "__KOMODO_EXIT_CODE:";

/** Name prefix of the terminals the calls create for themselves. */
const OWN_TERMINAL_PREFIX = "mcp-exec-";

/** Give an unacknowledged creation or a transient deletion failure time to settle. */
const CLEANUP_RETRY_DELAY_MS = 5_000;

/**
 * Build the terminal's shell with PTY input echo disabled.
 *
 * Komodo Periphery sends its command scaffold as a multi-line string to the
 * PTY. Without `stty -echo`, the PTY echoes each scaffold line back into stdout
 * and Periphery's sentinel-matching loop fires on the echo rather than on the
 * real `printf` output — so the stream closes before the actual command output
 * arrives, returning the echoed scaffold with no exit code. Disabling echo makes
 * the sentinel match the real output. Used by every target.
 *
 * Workaround until upstream fix: `\n` to `\\n` in the scaffold printf format
 * literal, or a dedicated exec API without the scaffold.
 */
function echoSuppressedShell(shell: string): string {
  return `sh -c 'stty -echo; exec ${shell}'`;
}

/** The init of a named terminal: the same shell, recreated only when it changes. */
function echoSuppressedInit(shell: string): Types.InitTerminal {
  return { command: echoSuppressedShell(shell), recreate: Types.TerminalRecreateMode.DifferentCommand };
}

/**
 * Parses and validates a raw exit-code value from the Komodo sentinel.
 *
 * The PTY echo can inject the printf format literal `"%d"` or other
 * non-numeric strings before the real sentinel arrives. Any value that
 * is not a valid integer is treated as unknown and returned as `null`.
 */
function parseExitCode(raw: string): string | null {
  const trimmed = raw.trim();
  return /^-?\d+$/.test(trimmed) ? trimmed : null;
}

// ============================================================================
// Output Collection
// ============================================================================

/** Where a command runs, as Komodo's terminal API names it. */
type TerminalTarget = Types.ExecuteTerminalBody["target"];

interface TerminalResult {
  readonly output: string;
  readonly exitCode: string | null;
  readonly truncated: boolean;
}

/** Buffers a command's output, with truncation and progress reporting. */
class OutputBuffer {
  private readonly lines: string[] = [];
  private totalLength = 0;
  private truncated = false;
  private lineCount = 0;
  private progressPending = false;

  /** Append a line; past {@link MAX_OUTPUT_LENGTH} the rest is counted but dropped. */
  addLine(line: string): void {
    this.lineCount++;
    if (this.truncated) return;

    this.totalLength += line.length + 1;
    if (this.totalLength > MAX_OUTPUT_LENGTH) {
      this.truncated = true;
      this.lines.push("... [output truncated]");
    } else {
      this.lines.push(line);
    }
  }

  /** Report progress to the MCP client if the line threshold is reached. */
  async reportProgress(reporter?: ProgressReporter): Promise<void> {
    if (!reporter || this.progressPending || this.lineCount % PROGRESS_INTERVAL !== 0) return;
    this.progressPending = true;
    try {
      await reporter({
        progress: Math.min(this.lineCount, ESTIMATED_TOTAL_LINES),
        total: ESTIMATED_TOTAL_LINES,
        message: `Received ${this.lineCount} lines...`,
      });
    } catch {
      // Best effort: notification delivery must not interrupt execution or cleanup.
    } finally {
      this.progressPending = false;
    }
  }

  /** Note that the command ran out of time. */
  markTimeout(note: string): void {
    this.lines.push(`... [timeout after 5 minutes${note}]`);
    this.truncated = true;
  }

  result(exitCode: string | null): TerminalResult {
    // Trim leading/trailing empty lines injected by Komodo's scaffold protocol
    // (printf outputs a \n before and after the sentinel lines). Internal blank
    // lines that are part of real command output are preserved.
    return { output: this.lines.join("\n").trim(), exitCode, truncated: this.truncated };
  }
}

/** What to run, as the tool's arguments give it. */
interface CommandSpec {
  readonly command: string;
  readonly shell: string;
  /** A terminal that keeps its state across calls (server only); without one, the call has its own. */
  readonly terminal?: string | undefined;
}

/**
 * Run one command in its terminal and collect its output.
 *
 * @param api - Komodo's API for the caller
 * @param target - Where the command runs
 * @param spec - The command, its shell, and a terminal to keep it in
 * @param abortSignal - The tool call's cancellation
 * @param reportProgress - Progress back to the MCP client, when it asked for it
 */
async function runCommand(
  api: KomodoApi,
  target: TerminalTarget,
  spec: CommandSpec,
  abortSignal: AbortSignal,
  reportProgress?: ProgressReporter,
): Promise<TerminalResult> {
  checkCancelled(abortSignal, "executeTerminal");
  if (spec.terminal !== undefined) {
    const init = echoSuppressedInit(spec.shell);
    return collectOutput(api, { target, terminal: spec.terminal, command: spec.command, init }, abortSignal, {
      reportProgress,
      timeoutNote: ` - the command may still be running in terminal "${spec.terminal}"`,
    });
  }

  const name = `${OWN_TERMINAL_PREFIX}${randomUUID()}`;
  try {
    // Waited for even if the call is cancelled meanwhile, so it is known whether there is a
    // terminal to remove.
    const command = echoSuppressedShell(spec.shell);
    await api.write("CreateTerminal", { target, name, command }, { cancellable: false });
  } catch (error) {
    // Without a definitive response, the terminal may exist. Treat server errors
    // conservatively, including permission refusals that Core reports as HTTP 500.
    if (!(error instanceof KomodoRequestError) || error.status === 1 || error.status === 408 || error.status >= 500) {
      await removeTerminal(api, target, name, true);
    }
    throw error;
  }
  try {
    checkCancelled(abortSignal, "executeTerminal");
    return await collectOutput(api, { target, terminal: name, command: spec.command }, abortSignal, {
      reportProgress,
      timeoutNote: "",
    });
  } finally {
    await removeTerminal(api, target, name);
  }
}

/**
 * Stream a command's output until it ends, the call is cancelled, or the time is up. A command
 * that ran out of time returns what it printed, with no exit code.
 */
async function collectOutput(
  api: KomodoApi,
  request: Types.ExecuteTerminalBody,
  abortSignal: AbortSignal,
  {
    reportProgress,
    timeoutNote,
  }: { readonly reportProgress?: ProgressReporter | undefined; readonly timeoutNote: string },
): Promise<TerminalResult> {
  const buffer = new OutputBuffer();
  const limit = deadline(TERMINAL_TIMEOUT_MS);
  const signal = AbortSignal.any([abortSignal, limit.signal]);
  let exitCode: string | null = null;
  try {
    for await (const line of await api.execute_terminal_stream(request, signal)) {
      signal.throwIfAborted();
      if (line.startsWith(EXIT_CODE_PREFIX)) {
        // The last valid marker counts: an echo can bring in `%d`, a command can print one.
        exitCode = parseExitCode(line.slice(EXIT_CODE_PREFIX.length)) ?? exitCode;
        continue;
      }
      buffer.addLine(line);
      void buffer.reportProgress(reportProgress);
    }
    signal.throwIfAborted();
    return buffer.result(exitCode);
  } catch (error) {
    checkCancelled(abortSignal, "executeTerminal");
    if (!limit.signal.aborted) throw error;
    buffer.markTimeout(timeoutNote);
    return buffer.result(null);
  } finally {
    limit.clear();
  }
}

/**
 * Remove a terminal the call created. Its own request: it runs even when the call was cancelled.
 * A failed delete gets one retry. When creation was unacknowledged, even a successful
 * delete may have been a no-op, so retry once and record the remaining uncertainty.
 * The delay and one extra request add bounded latency. Creation can still finish
 * after both attempts.
 */
async function removeTerminal(
  api: KomodoApi,
  target: TerminalTarget,
  terminal: string,
  creationUncertain = false,
): Promise<void> {
  for (const delay of [0, CLEANUP_RETRY_DELAY_MS]) {
    if (delay) await sleep(delay);
    try {
      await api.write("DeleteTerminal", { target, terminal }, { cancellable: false });
      if (!creationUncertain) return;
    } catch {
      // Preserve the command or creation error if the cleanup requests also fail.
    }
  }
  getCurrentToolContext()?.recordAuditDetail({ effect: { terminal, target, cleanup: "unconfirmed" } });
  logger.warn("Terminal cleanup unconfirmed for %s (%s)", terminal, target.type);
}

// ============================================================================
// Consolidated `komodo_exec` Tool
// ============================================================================

export const execTool = defineTool({
  name: "komodo_exec",
  description: [
    "Execute a shell command on a Komodo target. `target` selects the context:",
    "server (server[, shell, terminal]) | container (server, container[, shell]) | deployment (deployment[, shell]) | stack_service (stack, service[, shell]).",
    "Each call runs in a terminal of its own, unless `terminal` names a shared one on the server. Output ≤50 KB; timeout 5 min.",
  ].join("\n"),
  input: execInputSchema,
  output: execOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
  },
  _meta: { category: ToolCategories.TERMINAL },
  requiredScopes: [ToolScopes.ADMIN],
  handler: async (args, { abortSignal, reportProgress }) => {
    const komodo = requireClient();
    requireMinimalVersion(await readCoreVersion(), KOMODO_MINIMAL_API_VERSION, "komodo_exec");
    // Shown in the confirmation prompt — keep it recognizable but bounded.
    const commandPreview = args.command.length > 200 ? `${args.command.slice(0, 200)}…` : args.command;
    // Core can retain the supplied name at creation but looks up execution by ID.
    const resolveResource = async (type: "Deployment" | "Stack", reference: string) => {
      try {
        return await wrapApiCall(
          `resolveTerminal${type}`,
          async () => {
            const resource =
              type === "Deployment"
                ? await komodo.client.read("GetDeployment", { deployment: reference })
                : await komodo.client.read("GetStack", { stack: reference });
            const id = resource._id?.$oid;
            if (!id) throw ApiError.invalidResponse(`${type} has no ID`);
            return { canonicalId: id, name: resource.name };
          },
          abortSignal,
        );
      } catch (error) {
        recordAffected(type, reference);
        throw error;
      }
    };
    const run = (operation: string, target: TerminalTarget, terminal?: string) =>
      wrapApiCall(
        operation,
        () =>
          runCommand(
            komodo.client,
            target,
            { command: args.command, shell: args.shell, terminal },
            abortSignal,
            reportProgress,
          ),
        abortSignal,
      );
    const common = (result: TerminalResult) => ({
      command: args.command,
      output: result.output,
      exit_code: result.exitCode,
      truncated: result.truncated,
    });

    switch (args.target) {
      case "server": {
        if (!args.server) throw ValidationError.fieldRequired("server");
        const server = args.server;
        await requireKomodoPermission({ type: "Server", id: server }, Types.PermissionLevel.Execute);
        await requireDestructiveConfirmation({
          action: "execute shell command on",
          resourceType: "server",
          resourceId: server,
          detail: `Command: ${commandPreview}`,
        });
        const result = await run("executeServerTerminal", { type: "Server", params: { server } }, args.terminal);
        const payload = { target: "server" as const, ...common(result), server };
        return structured(payload, { text: renderExecResult(payload) });
      }

      case "container": {
        if (!args.server) throw ValidationError.fieldRequired("server");
        if (!args.container) throw ValidationError.fieldRequired("container");
        const server = args.server;
        const container = args.container;
        await requireKomodoPermission({ type: "Server", id: server }, Types.PermissionLevel.Execute);
        await requireDestructiveConfirmation({
          action: "execute shell command in",
          resourceType: "container",
          resourceId: container,
          detail: `On server "${server}"; command: ${commandPreview}`,
        });
        const result = await run("executeContainerExec", { type: "Container", params: { server, container } });
        const payload = { target: "container" as const, ...common(result), server, container };
        return structured(payload, { text: renderExecResult(payload) });
      }

      case "deployment": {
        if (!args.deployment) throw ValidationError.fieldRequired("deployment");
        const deployment = args.deployment;
        const resolved = await resolveResource("Deployment", deployment);
        await requireKomodoPermission({ type: "Deployment", id: resolved.canonicalId }, Types.PermissionLevel.Execute, {
          reference: deployment,
          name: resolved.name,
        });
        await requireDestructiveConfirmation({
          action: "execute shell command in",
          resourceType: "deployment",
          resourceId: deployment,
          resolved,
          detail: `Command: ${commandPreview}`,
        });
        const result = await run("executeDeploymentExec", {
          type: "Deployment",
          params: { deployment: resolved.canonicalId },
        });
        const payload = { target: "deployment" as const, ...common(result), deployment };
        return structured(payload, { text: renderExecResult(payload) });
      }

      case "stack_service": {
        if (!args.stack) throw ValidationError.fieldRequired("stack");
        if (!args.service) throw ValidationError.fieldRequired("service");
        const stack = args.stack;
        const service = args.service;
        const resolved = await resolveResource("Stack", stack);
        await requireKomodoPermission({ type: "Stack", id: resolved.canonicalId }, Types.PermissionLevel.Execute, {
          reference: stack,
          name: resolved.name,
        });
        await requireDestructiveConfirmation({
          action: "execute shell command in",
          resourceType: "stack service",
          resourceId: `${stack}/${service}`,
          resolved,
          detail: `Command: ${commandPreview}`,
        });
        const result = await run("executeStackServiceExec", {
          type: "Stack",
          params: { stack: resolved.canonicalId, service },
        });
        const payload = { target: "stack_service" as const, ...common(result), stack, service };
        return structured(payload, { text: renderExecResult(payload) });
      }
    }
  },
});
