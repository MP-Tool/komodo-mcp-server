import "../../utils/polyfills.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { after, before, mock, test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { logger, OperationCancelledError } from "mcp-server-framework";
import type { ToolContext } from "mcp-server-framework";
import { configureKomodoConnections, stopKomodoConnections } from "../../client.js";
import { config, resolveKomodoConfig } from "../../config/env.js";
import { execTool } from "../terminal.js";

interface TerminalRequest {
  target?: { type: string; params: Record<string, string> };
  name?: string;
  terminal?: string;
  command?: string;
  init?: { command: string };
}

let onRequest: (path: string, body: TerminalRequest, signal: AbortSignal) => Promise<Response> | Response;

before(async () => {
  process.env["KOMODO_URL"] = "http://core.invalid";
  process.env["KOMODO_API_KEY"] = "test-key";
  process.env["KOMODO_API_SECRET"] = "test-secret";
  process.env["MCP_CONFIRM_DESTRUCTIVE"] = "false";
  resolveKomodoConfig();
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/version") return new Response("2.3.4");
    if (path === "/read/GetVersion") return Response.json({ version: "2.3.4" });
    assert.ok(typeof init?.body === "string" && init.signal);
    return onRequest(path, JSON.parse(init.body) as TerminalRequest, init.signal);
  });
  await configureKomodoConnections({ anonymousMode: true });
});

after(() => {
  stopKomodoConnections();
  mock.restoreAll();
});

async function callTerminal(input: Record<string, unknown> = {}, context: Partial<ToolContext> = {}) {
  const result = await execTool.handler(
    execTool.input.parse({ target: "server", server: "server-a", command: "fixture", ...input }),
    {
      abortSignal: new AbortController().signal,
      caller: { remoteAddress: undefined },
      recordAuditDetail() {},
      requestId: "test",
      sendNotification: async () => {},
      sessionId: "test",
      stateless: false,
      ...context,
    },
  );
  assert.ok(execTool.output);
  return execTool.output.parse(result.structuredContent);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function mockTimers(t: TestContext): void {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

function pendingStream(signal: AbortSignal, initialOutput = "") {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(initialOutput));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
  );
}

const createPath = "/write/CreateTerminal";
const executePath = "/terminal/execute";
const deletePath = "/write/DeleteTerminal";
const resourceId = "0123456789abcdef01234567";

for (const version of ["2.2.0", "2.3.4"]) {
  for (const [type, field, target] of [
    ["Deployment", "deployment", "deployment"],
    ["Stack", "stack", "stack_service"],
  ] as const) {
    for (const supplied of ["by-name", resourceId]) {
      test(`Modeled Core/Periphery ${version} ${type}: ${supplied} uses the canonical ID throughout`, async () => {
        const requests: { path: string; body: TerminalRequest }[] = [];
        const terminals = new Set<string>();
        onRequest = (path, body) => {
          if (path === `/read/Get${type}`) return Response.json({ _id: { $oid: resourceId }, name: "by-name" });
          requests.push({ path, body });
          const id = body.target?.params[field];
          if (path === createPath) {
            terminals.add(`${id}/${body.name}`);
            return Response.json({});
          }
          if (path === executePath) {
            if (!terminals.has(`${resourceId}/${body.terminal}`)) {
              return Response.json({ error: "No terminal" }, { status: 404 });
            }
            return new Response("fixture output\n__KOMODO_EXIT_CODE:0\n");
          }
          assert.equal(path, deletePath);
          terminals.delete(`${version === "2.3.4" ? resourceId : id}/${body.terminal}`);
          return Response.json({});
        };
        const args = { target, [field]: supplied, ...(type === "Stack" && { service: "web" }) };
        const result = await callTerminal(args);
        assert.equal(result.exit_code, "0");
        assert.equal(result[field], supplied);
        assert.equal(terminals.size, 0);
        assert.deepEqual(
          requests.map(({ path }) => path),
          [createPath, executePath, deletePath],
        );
        assert.match(requests[0]?.body.name ?? "", /^mcp-exec-/);
        for (const { body } of requests) {
          assert.deepEqual(body.target, {
            type,
            params: { [field]: resourceId, ...(type === "Stack" && { service: "web" }) },
          });
          assert.equal(body.name ?? body.terminal, requests[0]?.body.name);
          assert.equal(body.init, undefined);
        }
      });
    }
  }
}

test("a missing canonical ID prevents terminal creation", async () => {
  const requests: string[] = [];
  onRequest = (path) => {
    requests.push(path);
    return Response.json({});
  };
  await assert.rejects(callTerminal({ target: "deployment", deployment: "by-name" }), /Deployment has no ID/);
  assert.deepEqual(requests, ["/read/GetDeployment"]);
});

test("concurrent server and container calls isolate their terminals and output", async () => {
  const active = new Map<string, TerminalRequest["target"]>();
  const names = new Set<string>();
  onRequest = async (path, body) => {
    if (path === createPath) {
      assert.ok(body.name && !names.has(body.name));
      names.add(body.name);
      active.set(body.name, body.target);
      return Response.json({});
    }
    assert.ok(body.terminal && active.has(body.terminal));
    assert.deepEqual(body.target, active.get(body.terminal));
    if (path === deletePath) {
      active.delete(body.terminal);
      return Response.json({});
    }
    assert.equal(path, executePath);
    await setImmediate();
    return new Response(`${body.command}\n__KOMODO_EXIT_CODE:0\n`);
  };
  const results = await Promise.all([
    callTerminal({ command: "one" }),
    callTerminal({ command: "two" }, { sessionId: "other" }),
    callTerminal({ target: "container", container: "fixture", command: "three" }),
  ]);
  assert.deepEqual(
    results.map(({ output }) => output),
    ["one", "two", "three"],
  );
  assert.equal(names.size, 3);
  assert.equal(active.size, 0);
});

test("an explicitly named terminal keeps its name and initialization without cleanup", async () => {
  onRequest = (path, body) => {
    assert.equal(path, executePath);
    assert.equal(body.terminal, "persistent");
    assert.ok(body.init?.command);
    return Response.json({ error: "command failed" }, { status: 500 });
  };
  await assert.rejects(callTerminal({ terminal: "persistent" }), /command failed/);
});

test("an explicit creation refusal does not execute or delete", async () => {
  const requests: string[] = [];
  onRequest = (path) => {
    requests.push(path);
    return Response.json({ error: "permission denied" }, { status: 403 });
  };
  await assert.rejects(callTerminal(), /permission denied/);
  assert.deepEqual(requests, [createPath]);
});

test("caller cancellation during acknowledged creation still cleans up without executing", async () => {
  const caller = new AbortController();
  const requests: string[] = [];
  let name: string | undefined;
  onRequest = (path, body, signal) => {
    requests.push(path);
    if (path === createPath) {
      name = body.name;
      caller.abort();
    } else {
      assert.ok(name);
      assert.equal(body.terminal, name);
    }
    assert.equal(signal.aborted, false);
    return Response.json({});
  };
  await assert.rejects(callTerminal({}, { abortSignal: caller.signal }), OperationCancelledError);
  assert.deepEqual(requests, [createPath, deletePath]);
});

test("a lost creation body times out, then cleanup retries after delayed creation", { timeout: 1_000 }, async (t) => {
  mockTimers(t);
  const caller = new AbortController();
  const creation = deferred<AbortSignal>();
  const firstDeletion = deferred<undefined>();
  const requests: string[] = [];
  let name: string | undefined;
  const active = new Set<string>();
  onRequest = (path, body, signal) => {
    requests.push(path);
    if (path === createPath) {
      name = body.name;
      creation.resolve(signal);
      return pendingStream(signal, "{");
    }
    assert.equal(path, deletePath);
    assert.ok(name);
    assert.equal(body.terminal, name);
    assert.equal(signal.aborted, false);
    active.delete(name);
    firstDeletion.resolve(undefined);
    return Response.json({});
  };
  const rejected = assert.rejects(callTerminal({}, { abortSignal: caller.signal }), OperationCancelledError);
  const creationSignal = await creation.promise;
  caller.abort();
  assert.equal(creationSignal.aborted, false);
  t.mock.timers.tick(config.KOMODO_API_TIMEOUT_MS);
  await firstDeletion.promise;
  await setImmediate();
  assert.ok(name);
  active.add(name);
  t.mock.timers.tick(5_000);
  await rejected;
  assert.equal(creationSignal.aborted, true);
  assert.deepEqual(requests, [createPath, deletePath, deletePath]);
  assert.equal(active.size, 0);
});

for (const transient of [true, false]) {
  test(
    `cleanup ${transient ? "recovers from a transient failure" : "exhausts its retry"} and preserves the execution error`,
    { timeout: 1_000 },
    async (t) => {
      mockTimers(t);
      const firstDeletion = deferred<undefined>();
      const diagnostics = t.mock.method(Object.getPrototypeOf(logger) as Pick<typeof logger, "warn">, "warn", () => {});
      const deletions: string[] = [];
      let terminal: string | undefined;
      onRequest = (path, body) => {
        if (path === createPath) {
          terminal = body.name;
          return Response.json({});
        }
        if (path === executePath) return Response.json({ error: "operation failed" }, { status: 500 });
        assert.equal(path, deletePath);
        assert.equal(body.terminal, terminal);
        assert.ok(body.terminal);
        deletions.push(body.terminal);
        firstDeletion.resolve(undefined);
        if (transient && deletions.length === 2) return Response.json({});
        return Response.json({ error: "private cleanup failure detail" }, { status: 500 });
      };
      const rejected = assert.rejects(callTerminal(), /operation failed/);
      await firstDeletion.promise;
      await setImmediate();
      t.mock.timers.tick(5_000);
      await rejected;
      assert.deepEqual(deletions, [terminal, terminal]);
      const warnings = JSON.stringify(diagnostics.mock.calls.map(({ arguments: args }) => args));
      assert.equal(warnings.includes("cleanup unconfirmed"), !transient);
      if (!transient) assert.ok(terminal && warnings.includes(terminal));
      assert.ok(!warnings.includes("private cleanup failure detail"));
    },
  );
}

for (const stop of ["deadline", "caller"] as const) {
  test(`stdio backpressure cannot delay terminal cleanup after ${stop}`, { timeout: 1_000 }, async (t) => {
    mockTimers(t);
    const caller = new AbortController();
    const stdout = new PassThrough({ highWaterMark: 32 });
    const transport = new StdioServerTransport(new PassThrough(), stdout);
    const started = deferred<undefined>();
    const reportProgress = t.mock.fn(async () => {
      const delivery = transport.send({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 50 } });
      started.resolve(undefined);
      await delivery;
      return true;
    });
    let deleted = false;
    onRequest = (path, _body, signal) => {
      if (path === executePath) return pendingStream(signal, "line\n".repeat(150));
      if (path === deletePath) deleted = true;
      return Response.json({});
    };

    try {
      const result = callTerminal({}, { abortSignal: caller.signal, reportProgress });
      const checked =
        stop === "caller"
          ? assert.rejects(result, OperationCancelledError)
          : result.then(({ output, truncated, exit_code }) => {
              assert.match(output, /timeout after 5 minutes/);
              assert.equal(truncated, true);
              assert.equal(exit_code, null);
            });
      await started.promise;
      await setImmediate();
      assert.equal(stdout.writableNeedDrain, true);
      assert.equal(stdout.listenerCount("drain"), 1);
      if (stop === "caller") caller.abort();
      else t.mock.timers.tick(300_000);
      void checked.catch(() => {});
      await setImmediate();
      assert.equal(deleted, true);
      await checked;
      assert.equal(reportProgress.mock.callCount(), 1);
    } finally {
      if (stdout.writableNeedDrain) {
        const drained = once(stdout, "drain");
        stdout.resume();
        await drained;
      }
      stdout.destroy();
    }
  });
}

test("rejected progress never fails a completed command", async () => {
  const requests: string[] = [];
  onRequest = (path) => {
    requests.push(path);
    if (path === executePath) return new Response("line\n".repeat(50) + "__KOMODO_EXIT_CODE:4\n");
    return Response.json({});
  };
  const result = await callTerminal({}, { reportProgress: async () => Promise.reject(new Error("delivery failed")) });
  assert.equal(result.exit_code, "4");
  assert.deepEqual(requests, [createPath, executePath, deletePath]);
});
