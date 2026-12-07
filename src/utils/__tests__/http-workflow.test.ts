import "../polyfills.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { OperationCancelledError } from "mcp-server-framework";
import { configureKomodoConnections, stopKomodoConnections } from "../../client.js";
import { config } from "../../config/index.js";
import { ApiError, ConnectionError } from "../../errors/index.js";
import { requireClient } from "../api-helpers.js";
import { wrapExecuteAndPoll } from "../polling.js";

const workflowMs = 30 * 60 * 1_000;
const submitPath = "/execute/RunAction";

for (const [phase, end] of [
  ["headers", "request timeout"],
  ["body", "workflow deadline"],
  ["body", "caller cancellation"],
] as const) {
  test(`native HTTP: ${end} interrupts stalled response ${phase}`, { timeout: 3_000 }, async (t) => {
    const paths: string[] = [];
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let closed!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === "/version" || req.url === "/read/GetVersion") {
        res.end(req.url === "/version" ? "2.3.4" : '{"version":"2.3.4"}');
        return;
      }
      paths.push(req.url ?? "");
      if (req.url !== submitPath) {
        res.writeHead(500).end();
        return;
      }
      res.once("close", closed);
      if (phase === "headers") started();
      else res.writeHead(200, { "content-type": "application/json" }).write("{", started);
    });
    t.after(async () => {
      stopKomodoConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    process.env["KOMODO_URL"] = `http://127.0.0.1:${address.port}`;
    process.env["KOMODO_API_KEY"] = "fixture-key";
    process.env["KOMODO_API_SECRET"] = "fixture-secret";
    await configureKomodoConnections({ anonymousMode: true });

    const original = config.KOMODO_API_TIMEOUT_MS;
    const requestMs = 12_345;
    config.KOMODO_API_TIMEOUT_MS = end === "request timeout" ? requestMs : workflowMs + 10_000;
    t.after(() => {
      config.KOMODO_API_TIMEOUT_MS = original;
    });
    // Fire only the selected deadline once the peer is stalled. Leave socket and
    // connection-monitor timers alone.
    const nativeTimeout = setTimeout;
    const timerMs = end === "request timeout" ? requestMs : workflowMs;
    let expire: (() => void) | undefined;
    t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
      if (args[1] === timerMs && !expire) expire = args[0];
      return nativeTimeout(...args);
    });
    const caller = new AbortController();
    t.after(() => caller.abort());
    const result = wrapExecuteAndPoll(
      "deploy",
      (signal) => {
        const options = { signal, cancellable: true };
        return requireClient().client.execute("RunAction", { action: "fixture" }, options);
      },
      caller.signal,
    );
    const rejected = assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /outcome in Komodo is unknown.*komodo_update_list/);
      if (end === "request timeout") {
        assert.ok(error instanceof ConnectionError);
        assert.match(error.message, /KOMODO_API_TIMEOUT_MS/);
      } else if (end === "workflow deadline") {
        assert.ok(error instanceof ApiError);
        assert.match(error.message, /workflow deadline/);
      } else {
        assert.ok(error instanceof OperationCancelledError);
      }
      return true;
    });

    await pending;
    await setImmediate();
    if (end === "caller cancellation") caller.abort();
    else {
      assert.ok(expire);
      expire();
    }
    await rejected;
    await disconnected;
    assert.deepEqual(paths, [submitPath]);
  });
}
