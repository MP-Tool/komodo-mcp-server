import "../polyfills.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OperationCancelledError } from "mcp-server-framework";
import { createKomodoApi } from "../../client.js";
import { config } from "../../config/index.js";

test("a request signal and the caller scope both reach fetch without affecting another caller", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const caller = new AbortController();
  const workflow = new AbortController();
  let activeCaller: AbortSignal | undefined = caller.signal;
  const api = createKomodoApi("http://core.invalid", { type: "jwt", jwt: "fixture-jwt" }, () => ({
    signal: activeCaller,
    callerAddress: "2001:db8::1",
  }));
  const requests: { signal: AbortSignal; headers: Headers }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    requests.push({ signal, headers: new Headers(init.headers) });
    if (requests.length % 2 === 0) return Response.json({ version: "2.3.4" });
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")), { once: true });
    });
  });
  const options = { signal: workflow.signal, cancellable: true };
  const submission = api.execute("RunAction", { action: "fixture" }, options);
  void submission.catch(() => {});
  activeCaller = undefined;
  assert.deepEqual(await api.read("GetVersion", {}), { version: "2.3.4" });
  workflow.abort(new DOMException("Workflow deadline", "TimeoutError"));
  assert.equal(requests[0]?.signal.aborted, true);
  await assert.rejects(submission, OperationCancelledError);
  assert.equal(caller.signal.aborted, false);

  activeCaller = caller.signal;
  const readOptions = { signal: new AbortController().signal, cancellable: true };
  const read = api.read("GetVersion", {}, readOptions);
  caller.abort();
  await assert.rejects(read, OperationCancelledError);
  t.mock.timers.tick(config.KOMODO_API_TIMEOUT_MS);
  assert.deepEqual(
    requests.map(({ signal }) => signal.aborted),
    [true, false, true],
  );
  for (const { headers } of requests) {
    assert.equal(headers.get("authorization"), "fixture-jwt");
    assert.equal(headers.get("forwarded"), 'for="[2001:db8::1]"');
    assert.equal(headers.get("x-forwarded-for"), "2001:db8::1");
  }
});

test("a non-cancellable request retains its own HTTP deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const api = createKomodoApi("http://core.invalid", { type: "api-key", key: "key", secret: "secret" }, () => ({
    signal: AbortSignal.abort(),
    callerAddress: undefined,
  }));
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    const signal = init?.signal;
    const headers = new Headers(init?.headers);
    assert.ok(signal);
    assert.equal(headers.get("x-api-key"), "key");
    assert.equal(headers.get("x-api-secret"), "secret");
    requestSignal = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Request aborted", "AbortError")), { once: true });
    });
  });
  const deletion = api.write("DeleteAction", { id: "fixture" }, { cancellable: false });
  assert.equal(requestSignal?.aborted, false);
  t.mock.timers.tick(config.KOMODO_API_TIMEOUT_MS);
  await assert.rejects(deletion, /KOMODO_API_TIMEOUT_MS/);
  assert.equal(requestSignal.aborted, true);
});
