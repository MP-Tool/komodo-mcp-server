import "../polyfills.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, before, mock, test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Types } from "komodo_client";
import { AuthorizationError, logger, OperationCancelledError, ToolRegistry } from "mcp-server-framework";
import type { ToolContext } from "mcp-server-framework";
import { SecretScrubber } from "mcp-server-framework/logger";
import { configureKomodoConnections, stopKomodoConnections } from "../../client.js";
import { config } from "../../config/index.js";
import { ApiError, AuthenticationError, ConnectionError } from "../../errors/index.js";
import { actionActionTool } from "../../tools/action.js";
import { requireClient } from "../api-helpers.js";
import { wrapExecuteAndPoll } from "../polling.js";

const workflowMs = 30 * 60 * 1_000;
const updateId = "0123456789abcdef01234567";
const inProgress = {
  _id: { $oid: updateId },
  status: Types.UpdateStatus.InProgress,
  logs: [{ stage: "deploy", stdout: "", stderr: "", success: true }],
};
const complete = { ...inProgress, status: Types.UpdateStatus.Complete, success: true };
const submitPath = "/execute/RunAction";
const pollPath = "/read/GetUpdate";

before(async () => {
  process.env["KOMODO_URL"] = "http://core.invalid";
  process.env["KOMODO_API_KEY"] = "fixture-key";
  process.env["KOMODO_API_SECRET"] = "fixture-secret";
  config.MCP_CONFIRM_DESTRUCTIVE = false;
  const fetch = mock.method(globalThis, "fetch", async () => Response.json({ version: "2.3.4" }));
  try {
    await configureKomodoConnections({ anonymousMode: true });
  } finally {
    fetch.mock.restore();
  }
});

after(stopKomodoConnections);

function submit(signal?: AbortSignal) {
  const options = { signal, cancellable: true };
  return requireClient().client.execute("RunAction", { action: "fixture" }, options);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function mockRequests(t: TestContext, fixture: (path: string, signal: AbortSignal) => Response | Promise<Response>) {
  const paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/read/GetVersion") return Response.json({ version: "2.3.4" });
    if (path === "/version") return new Response("2.3.4");
    assert.ok(init?.signal);
    paths.push(path);
    if (path === pollPath) assert.equal(init.body, JSON.stringify({ id: updateId }));
    return fixture(path, init.signal);
  });
  return paths;
}

function clock(t: TestContext, requestLimit = config.KOMODO_API_TIMEOUT_MS, monotonic = () => Date.now()) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  syncBuiltinESMExports();
  t.mock.method(performance, "now", monotonic);
  const original = config.KOMODO_API_TIMEOUT_MS;
  config.KOMODO_API_TIMEOUT_MS = requestLimit;
  t.after(() => {
    config.KOMODO_API_TIMEOUT_MS = original;
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  return async (ms: number) => {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

function stalledBody(signal: AbortSignal, status = 200) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }),
    { status },
  );
}

test("submission uses part of the deadline and a late finishing poll cannot succeed", { timeout: 1_000 }, async (t) => {
  const advance = clock(t, workflowMs + 10_000);
  const submission = deferred<Response>();
  const latePoll = deferred<Response>();
  const pollStarted = deferred<AbortSignal>();
  const paths = mockRequests(t, (path, signal) => {
    if (path === submitPath) return submission.promise;
    pollStarted.resolve(signal);
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")), { once: true });
      void latePoll.promise.then(resolve);
    });
  });
  const result = wrapExecuteAndPoll("deploy", submit);
  void result.catch(() => {});
  await advance(workflowMs - 2_000);
  submission.resolve(Response.json(inProgress));
  await advance(1_000);
  const pollSignal = await pollStarted.promise;
  assert.equal(pollSignal.aborted, false);
  await advance(1_000);
  latePoll.resolve(Response.json(complete));
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.match(error.message, /30-minute workflow deadline/);
    assert.match(error.message, new RegExp(`komodo_update_info.*${updateId}`));
    return true;
  });
  assert.equal(pollSignal.aborted, true);
  assert.deepEqual(paths, [submitPath, pollPath]);
});

for (const part of ["headers", "body"] as const) {
  test(
    `stalled submission ${part} are aborted at the workflow deadline with unknown outcome`,
    { timeout: 1_000 },
    async (t) => {
      const advance = clock(t, workflowMs + 10_000);
      const started = deferred<AbortSignal>();
      const paths = mockRequests(t, (_path, signal) => {
        started.resolve(signal);
        if (part === "body") return stalledBody(signal);
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")), {
            once: true,
          });
        });
      });
      const result = wrapExecuteAndPoll("deploy", submit);
      void result.catch(() => {});
      const signal = await started.promise;
      await advance(workflowMs - 1);
      assert.equal(signal.aborted, false);
      await advance(1);
      assert.equal(signal.aborted, true);
      await assert.rejects(result, /30-minute workflow deadline.*outcome in Komodo is unknown.*komodo_update_list/);
      assert.deepEqual(paths, [submitPath]);
    },
  );
}

test("a stalled poll body ends at its HTTP request timeout with the accepted ID", { timeout: 1_000 }, async (t) => {
  const advance = clock(t, 2_000);
  const poll = deferred<AbortSignal>();
  const paths = mockRequests(t, (path, signal) => {
    if (path === submitPath) return Response.json(inProgress);
    poll.resolve(signal);
    return stalledBody(signal);
  });
  const result = wrapExecuteAndPoll("deploy", submit);
  void result.catch(() => {});
  await advance(1_000);
  const signal = await poll.promise;
  await advance(2_000);
  assert.equal(signal.aborted, true);
  await assert.rejects(result, (error: unknown) => {
    assert.ok(error instanceof ConnectionError);
    assert.match(error.message, new RegExp(`KOMODO_API_TIMEOUT_MS.*komodo_update_info.*${updateId}`));
    return true;
  });
  assert.deepEqual(paths, [submitPath, pollPath]);
});

for (const phase of ["before submission", "submission", "sleep", "poll"] as const) {
  test(`caller cancellation during ${phase} is local and never resubmits`, { timeout: 1_000 }, async (t) => {
    const advance = clock(t);
    const caller = new AbortController();
    const started = deferred<AbortSignal>();
    const paths = mockRequests(t, (path, signal) => {
      if (phase === "submission" || path === pollPath) {
        started.resolve(signal);
        return stalledBody(signal);
      }
      return Response.json(inProgress);
    });
    if (phase === "before submission") caller.abort();
    const result = wrapExecuteAndPoll("deploy", submit, caller.signal);
    void result.catch(() => {});
    if (phase === "poll") await advance(1_000);
    const requestSignal = phase === "submission" || phase === "poll" ? await started.promise : undefined;
    await setImmediate();
    caller.abort();
    if (requestSignal) assert.equal(requestSignal.aborted, true);
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof OperationCancelledError);
      if (phase === "submission") assert.match(error.message, /outcome in Komodo is unknown.*komodo_update_list/);
      if (phase === "sleep" || phase === "poll") {
        assert.match(error.message, /local wait cancelled/);
        assert.match(error.message, new RegExp(`komodo_update_info.*${updateId}`));
      }
      return true;
    });
    await advance(workflowMs);
    assert.deepEqual(
      paths,
      phase === "before submission" ? [] : phase === "poll" ? [submitPath, pollPath] : [submitPath],
    );
  });
}

for (const phase of ["stage", "completion", "reject"] as const) {
  test(
    `workflow completes despite ${phase === "reject" ? "failed" : `stalled ${phase}`} progress`,
    { timeout: 1_000 },
    async (t) => {
      const advance = clock(t);
      let polls = 0;
      const paths = mockRequests(t, (path) => {
        if (path === submitPath) return Response.json(inProgress);
        ++polls;
        return Response.json(polls === 1 && phase !== "completion" ? inProgress : complete);
      });
      const delivery = deferred<boolean>();
      const reporter = t.mock.fn(async () => {
        if (phase === "reject") throw new Error("progress delivery failed");
        return delivery.promise;
      });

      try {
        let completed = false;
        const result = wrapExecuteAndPoll("deploy", submit, undefined, reporter);
        void result.then(
          () => {
            completed = true;
          },
          () => {},
        );
        await advance(1_000);
        if (phase !== "completion") await advance(1_000);
        assert.equal(paths.filter((path) => path === pollPath).length, phase === "completion" ? 1 : 2);
        assert.equal(completed, true);
        assert.equal((await result).success, true);
        assert.equal(reporter.mock.callCount(), phase === "reject" ? 2 : 1);
      } finally {
        delivery.resolve(true);
      }
    },
  );
}

test("a definite permission refusal remains a permission error without retrying", async (t) => {
  const paths = mockRequests(t, () => Response.json({ error: "permission denied" }, { status: 403 }));
  await assert.rejects(wrapExecuteAndPoll("deploy", submit), AuthorizationError);
  assert.deepEqual(paths, [submitPath]);
});

test("a received HTTP 403 takes precedence over caller cancellation during its body", async (t) => {
  const caller = new AbortController();
  const headers = deferred<undefined>();
  const paths = mockRequests(t, (_path, signal) => {
    headers.resolve(undefined);
    return stalledBody(signal, 403);
  });
  const result = wrapExecuteAndPoll("deploy", submit, caller.signal);
  const refused = assert.rejects(result, AuthorizationError);
  await headers.promise;
  await setImmediate();
  caller.abort();
  await refused;
  assert.deepEqual(paths, [submitPath]);
});

test("elapsed workflow time prevents the next poll before the abort callback runs", async (t) => {
  let lag = 0;
  const advance = clock(t, workflowMs + 10_000, () => Date.now() + lag);
  const paths = mockRequests(t, () => Response.json(inProgress));
  const result = wrapExecuteAndPoll("deploy", submit);
  void result.catch(() => {});
  await setImmediate();
  lag = workflowMs;
  await advance(1_000);
  assert.deepEqual(paths, [submitPath]);
  await assert.rejects(result, /workflow deadline.*komodo_update_info/);
});

interface AuditRecord {
  target: string;
  detail?: { affected?: { id: string }[]; effect?: unknown };
}

async function auditEffect(actionId: string): Promise<unknown> {
  const entries = (await readFile("logs/audit.log", "utf8")).trim().split("\n");
  const record = entries
    .map((line) => JSON.parse(line) as AuditRecord)
    .reverse()
    .find(
      (entry) => entry.target === actionActionTool.name && entry.detail?.affected?.some(({ id }) => id === actionId),
    );
  assert.ok(record);
  return record.detail?.effect;
}

for (const scenario of [
  "immediate",
  "final",
  "cancelled poll",
  "cancelled submission",
  "refused submission",
  "late submission",
  "late poll",
  "poll unauthorized",
  "poll forbidden",
] as const) {
  test(`Framework action dispatch records the ${scenario} outcome`, { timeout: 1_500 }, async (t) => {
    let lag = 0;
    const requestLimit = scenario === "refused submission" ? workflowMs + 10_000 : config.KOMODO_API_TIMEOUT_MS;
    const advance = clock(t, requestLimit, () => Date.now() + lag);
    // SDK progress rate limiting needs the first timestamp to be nonzero.
    await advance(1_000);
    const server = new McpServer({ name: "test-server", version: "1.0.0" });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const completed = deferred<undefined>();
    const caller = new AbortController();
    const waiting = deferred<undefined>();
    let handlerError: unknown;
    t.after(async () => {
      await client.close();
      await server.close();
    });
    const tool = {
      ...actionActionTool,
      handler: async (args: unknown, context: ToolContext) => {
        try {
          return await actionActionTool.handler(actionActionTool.input.parse(args), context);
        } catch (error) {
          handlerError = error;
          throw error;
        } finally {
          completed.resolve(undefined);
        }
      },
    };
    ToolRegistry.bindToSdk(server, [tool], {
      logger,
      stateless: false,
      resultScrubber: process.env["MCP_SCRUB_ENABLED"] === "false" ? undefined : new SecretScrubber(),
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const paths = mockRequests(t, (path, signal) => {
      if ((scenario === "cancelled poll" && path === pollPath) || scenario === "cancelled submission") {
        waiting.resolve(undefined);
        return stalledBody(signal);
      }
      if (scenario === "refused submission") {
        waiting.resolve(undefined);
        return stalledBody(signal, 403);
      }
      if (path === pollPath && (scenario === "poll unauthorized" || scenario === "poll forbidden")) {
        return Response.json({ error: "fixture refusal" }, { status: scenario === "poll unauthorized" ? 401 : 403 });
      }
      if (scenario === "late submission" || (scenario === "late poll" && path === pollPath)) {
        lag = workflowMs;
        // Only the monotonic clock advances. The request and workflow timers are still pending.
        assert.equal(signal.aborted, false);
      }
      if (scenario === "immediate" || path === pollPath) {
        return Response.json({ ...complete, success: scenario === "immediate" });
      }
      return Response.json(inProgress);
    });
    const fixture = `fixture-${scenario.replace(" ", "-")}-${process.pid}`;
    const result = client.callTool(
      { name: actionActionTool.name, arguments: { action: "run", action_id: fixture } },
      undefined,
      { signal: caller.signal, timeout: workflowMs + 20_000 },
    );
    void result.catch(() => {});
    const polls = ["final", "cancelled poll", "late poll", "poll unauthorized", "poll forbidden"].includes(scenario);
    if (polls || scenario === "late submission") await advance(1_000);
    const cancelled = scenario.startsWith("cancelled");
    if (cancelled) {
      await waiting.promise;
      caller.abort();
      await assert.rejects(result);
    } else if (scenario === "refused submission") {
      await waiting.promise;
      await advance(workflowMs);
      assert.equal((await result).isError, true);
      assert.ok(handlerError instanceof AuthorizationError);
    } else if (scenario === "poll unauthorized" || scenario === "poll forbidden") {
      assert.equal((await result).isError, true);
      assert.ok(handlerError instanceof (scenario === "poll unauthorized" ? AuthenticationError : AuthorizationError));
      assert.match(handlerError.message, new RegExp(`komodo_update_info.*${updateId}`));
      assert.match(handlerError.recoveryHint ?? "", /komodo_update_info/);
      assert.equal(handlerError.context?.["updateId"], updateId);
    } else if (scenario === "late submission" || scenario === "late poll") {
      assert.equal((await result).isError, true);
      assert.ok(handlerError instanceof ApiError);
      assert.match(handlerError.message, new RegExp(`workflow deadline.*komodo_update_info.*${updateId}`));
      if (scenario === "late poll") assert.match(handlerError.message, /completed/);
    } else {
      assert.notEqual((await result).isError, true);
    }
    await completed.promise;
    await setImmediate();
    assert.deepEqual(
      await auditEffect(fixture),
      scenario === "refused submission"
        ? undefined
        : scenario === "cancelled submission"
          ? { submission: "unknown" }
          : scenario === "immediate" || scenario === "final" || scenario === "late poll"
            ? { updateId, status: complete.status, success: scenario === "immediate" }
            : { updateId, status: inProgress.status },
    );
    assert.deepEqual(paths, polls ? [submitPath, pollPath] : [submitPath]);
  });
}
