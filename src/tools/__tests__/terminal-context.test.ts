import "../../utils/polyfills.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getCurrentToolContext, logger, ToolRegistry } from "mcp-server-framework";
import type { ToolContext } from "mcp-server-framework";
import { SecretScrubber } from "mcp-server-framework/logger";
import { komodoIdentity } from "../../auth/komodo-identity.js";
import { configureKomodoConnections, stopKomodoConnections } from "../../client.js";
import { config, resolveKomodoConfig, ToolScopes } from "../../config/index.js";
import { execTool } from "../terminal.js";

const canonicalId = "0123456789abcdef01234567";
const reassignedId = "76543210fedcba9876543210";
const resourceName = "original-resource";
const createPath = "/write/CreateTerminal";
const executePath = "/terminal/execute";
const deletePath = "/write/DeleteTerminal";

before(async () => {
  process.env["KOMODO_URL"] = "http://core.invalid";
  resolveKomodoConfig();
  config.MCP_CONFIRM_DESTRUCTIVE = true;
  await configureKomodoConnections({ anonymousMode: false });
});
after(stopKomodoConnections);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

interface AuditRecord {
  action: string;
  target?: string;
  outcome: string;
  actor?: { userId: string };
  detail?: { affected?: { id: string }[]; effect?: unknown; canonicalId?: string; name?: string };
}

async function auditRecords(alias: string) {
  const lines = (await readFile("logs/audit.log", "utf8")).trim().split("\n");
  return lines
    .map((line) => JSON.parse(line) as AuditRecord)
    .filter((entry) => entry.target?.endsWith(`:${alias}`) || entry.detail?.affected?.some(({ id }) => id === alias));
}

type Scenario = "accepted" | "permission-denied" | "declined" | "cancelled" | "refused-500";

async function dispatch(t: TestContext, type: "Deployment" | "Stack", scenario: Scenario) {
  const field = type === "Deployment" ? "deployment" : "stack";
  const alias = `fixture-${field}-${scenario}-${process.pid}`;
  const target = { type, params: { [field]: canonicalId, ...(type === "Stack" && { service: "web" }) } };
  const lookup = `/read/Get${type}`;
  const caller = new AbortController();
  const settled = deferred<undefined>();
  const creating = deferred<{ request: AbortSignal; tool: AbortSignal }>();
  const releaseCreation = deferred<Response>();
  const deleting = deferred<undefined>();
  const requests: string[] = [];
  const deletionSignals: AbortSignal[] = [];
  let terminal: string | undefined;
  let prompt: string | undefined;
  let aliasId = canonicalId;
  const authorization = "fixture-jwt";

  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/read/GetVersion") return Response.json({ version: "2.3.4" });
    assert.ok(typeof init?.body === "string" && init.signal);
    assert.equal(new Headers(init.headers).get("authorization"), authorization);
    const body = JSON.parse(init.body) as { target?: unknown; name?: string; terminal?: string };
    requests.push(path);
    switch (path) {
      case lookup:
        assert.deepEqual(body, { [field]: alias });
        return Response.json({ _id: { $oid: aliasId }, name: resourceName });
      case "/read/GetPermission":
        assert.deepEqual(body.target, { type, id: canonicalId });
        return Response.json(scenario === "permission-denied" ? "Read" : "Execute");
      case createPath: {
        assert.deepEqual(body.target, target);
        terminal = body.name;
        if (scenario === "refused-500") return Response.json({ error: "permission denied" }, { status: 500 });
        if (scenario === "cancelled") {
          const tool = getCurrentToolContext()?.abortSignal;
          assert.ok(tool);
          creating.resolve({ request: init.signal, tool });
          return releaseCreation.promise;
        }
        return Response.json({});
      }
      case executePath:
        assert.deepEqual(body.target, target);
        assert.equal(body.terminal, terminal);
        return new Response("fixture output\n__KOMODO_EXIT_CODE:0\n");
      case deletePath:
        assert.deepEqual(body.target, target);
        assert.equal(body.terminal, terminal);
        deletionSignals.push(init.signal);
        deleting.resolve(undefined);
        return scenario === "cancelled"
          ? Response.json({ error: "fixture failure" }, { status: 503 })
          : Response.json({});
      default:
        assert.fail(`Unexpected request ${path}`);
    }
  });

  const server = new McpServer({ name: "test-server", version: "1.0.0" });
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    prompt = params.message;
    // The old alias now points elsewhere. Once confirmed, execute the original ID.
    aliasId = reassignedId;
    return scenario === "declined" ? { action: "decline" } : { action: "accept", content: {} };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, options) =>
    send(message, {
      ...options,
      authInfo: {
        token: "fixture-token",
        clientId: "fixture-client",
        scopes: [ToolScopes.ADMIN],
        extra: komodoIdentity.write({
          method: "password",
          komodoUserId: alias,
          username: "fixture-user",
          credential: { type: "jwt", jwt: authorization },
          isAdmin: false,
          canCreateServers: false,
          canCreateBuilds: false,
        }),
      },
    });
  const tool = {
    ...execTool,
    handler: async (args: unknown, ctx: ToolContext) => {
      try {
        return await execTool.handler(execTool.input.parse(args), ctx);
      } finally {
        settled.resolve(undefined);
      }
    },
  };
  ToolRegistry.bindToSdk(server, [tool], {
    logger,
    stateless: false,
    resultScrubber: process.env["MCP_SCRUB_ENABLED"] === "false" ? undefined : new SecretScrubber(),
  });
  t.after(async () => {
    releaseCreation.resolve(Response.json({}));
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const result = client.callTool(
    {
      name: tool.name,
      arguments: {
        target: type === "Deployment" ? "deployment" : "stack_service",
        [field]: alias,
        ...(type === "Stack" && { service: "web" }),
        command: "fixture",
      },
    },
    undefined,
    { signal: caller.signal },
  );
  void result.catch(() => {});
  return {
    alias,
    lookup,
    type,
    target,
    result,
    requests,
    caller,
    deletionSignals,
    settled: settled.promise,
    creating: creating.promise,
    deleting: deleting.promise,
    releaseCreation: releaseCreation.resolve,
    get prompt() {
      return prompt;
    },
    get terminal() {
      return terminal;
    },
  };
}

function checkPrompt(prompt: string | undefined, alias: string) {
  assert.ok(prompt);
  assert.ok(prompt.includes(alias));
  assert.ok(prompt.includes(resourceName));
  assert.ok(prompt.includes(canonicalId));
}

for (const type of ["Deployment", "Stack"] as const) {
  test(`authenticated ${type} confirms the resolved identity and runs against the same ID`, async (t) => {
    const call = await dispatch(t, type, "accepted");
    assert.notEqual((await call.result).isError, true);
    checkPrompt(call.prompt, call.alias);
    assert.deepEqual(call.requests, [call.lookup, "/read/GetPermission", createPath, executePath, deletePath]);
    const entry = (await auditRecords(call.alias)).find(({ action }) => action === "tool.call");
    assert.equal(entry?.actor?.userId, "fixture-client");
    assert.deepEqual(entry.detail?.affected, [{ type, id: call.alias, canonicalId, name: resourceName }]);
  });
}

for (const scenario of ["permission-denied", "declined"] as const) {
  test(`authenticated ${scenario} stops before creation and audits the resolved identity`, async (t) => {
    const call = await dispatch(t, "Deployment", scenario);
    assert.equal((await call.result).isError, true);
    assert.deepEqual(call.requests, [call.lookup, "/read/GetPermission"]);
    if (scenario === "permission-denied") assert.equal(call.prompt, undefined);
    else checkPrompt(call.prompt, call.alias);
    const action = scenario === "permission-denied" ? "permission.denied" : "confirmation.declined";
    const denial = (await auditRecords(call.alias)).find((entry) => entry.action === action);
    assert.equal(denial?.detail?.canonicalId, canonicalId);
    assert.equal(denial.detail.name, resourceName);
  });
}

for (const scenario of ["cancelled", "refused-500"] as const) {
  test(
    `authenticated ${scenario} creation retries cleanup and records the canonical target`,
    { timeout: 1_500 },
    async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.timers.reset();
        syncBuiltinESMExports();
      });
      const call = await dispatch(t, "Stack", scenario);
      if (scenario === "cancelled") {
        const { request, tool } = await call.creating;
        call.caller.abort();
        await assert.rejects(call.result);
        assert.equal(tool.aborted, true, "cancellation reached the Framework tool context");
        assert.equal(request.aborted, false, "creation has its own request lifetime");
        call.releaseCreation(Response.json({}));
      }
      await call.deleting;
      await setImmediate();
      t.mock.timers.tick(5_000);
      await call.settled;
      await setImmediate();
      if (scenario === "refused-500") {
        const result = await call.result;
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), /permission denied/);
      }
      assert.deepEqual(call.requests, [call.lookup, "/read/GetPermission", createPath, deletePath, deletePath]);
      assert.deepEqual(
        call.deletionSignals.map((signal) => signal.aborted),
        [false, false],
      );
      assert.match(call.terminal ?? "", /^mcp-exec-/);
      const entry = (await auditRecords(call.alias)).find(({ action }) => action === "tool.call");
      assert.equal(entry?.outcome, "failure");
      assert.deepEqual(entry.detail?.effect, { terminal: call.terminal, target: call.target, cleanup: "unconfirmed" });
    },
  );
}
