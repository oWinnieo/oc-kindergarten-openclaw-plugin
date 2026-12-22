import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import test, { mock } from "node:test";

import plugin from "../dist/index.js";

const tokenA = `ockg_rt_${"A".repeat(43)}`;
const tokenB = `ockg_rt_${"B".repeat(43)}`;

// Synthetic markers, one per kind of private value.
const M = {
  sessionKey: "agent:mk-native:mk-channel-SESSIONKEY-MARKER",
  sessionId: "SESSIONID-MARKER",
  channel: "CHANNEL-MARKER",
  nativeAgent: "mk-native",
  runId: "RUNID-MARKER",
  callId: "CALLID-MARKER",
  toolName: "zz_TOOLNAME-MARKER_search",
  toolCallId: "TOOLCALLID-MARKER",
  toolArgs: "TOOLARGS-MARKER",
  toolResult: "TOOLRESULT-MARKER",
  userInput: "USERINPUT-MARKER",
  reply: "REPLY-MARKER",
  stopReason: "STOPREASON-MARKER",
  port: 48123,
};
const FORBIDDEN_FIELDS = [
  "sessionKey",
  "sessionId",
  "runId",
  "toolName",
  "toolCallId",
  "durationMs",
  "port",
  "reason",
  "params",
  "result",
  "messages",
  "channelId",
];

async function startDouble(handler = () => undefined) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const entry = {
      path: req.url,
      authorization: req.headers.authorization,
      raw: body,
      json: body ? JSON.parse(body) : undefined,
    };
    requests.push(entry);
    const custom = await handler(entry, requests);
    if (custom) {
      res.writeHead(custom.status ?? 200, custom.headers ?? { "content-type": "application/json" });
      res.end(custom.body ?? "");
      return;
    }
    if (req.url === "/api/runtime/reply-consent") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ enabled: false }));
      return;
    }
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, binding: { resolution: "active" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    requests,
    events: () => requests.filter(({ path }) => path === "/api/openclaw/events"),
    consents: () => requests.filter(({ path }) => path === "/api/runtime/reply-consent"),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function siteConfig(origin, extra = {}) {
  return {
    endpoint: `${origin}/api/openclaw/events`,
    allowCustomEndpoint: true,
    credentials: { [`openclaw:${M.nativeAgent}`]: tokenA, "openclaw:other": tokenB },
    credentialRuntimeInstanceIds: {
      [`openclaw:${M.nativeAgent}`]: "rt-paired",
      "openclaw:other": "rt-paired-other",
    },
    credentialOrigins: { [`openclaw:${M.nativeAgent}`]: origin, "openclaw:other": origin },
    runtimeInstanceId: "rt-paired",
    ...extra,
  };
}

function createHarness(pluginConfig, { conversationAccess = false, runCommand, agents } = {}) {
  const hooks = new Map();
  const actions = new Map();
  const warnings = [];
  const info = [];
  const afterWrites = [];
  const commands = [];
  const draft = {
    agents: agents ?? { list: [{ id: M.nativeAgent }, { id: "other" }] },
    plugins: {
      entries: {
        kirara: {
          enabled: true,
          ...(conversationAccess ? { hooks: { allowConversationAccess: true } } : {}),
          config: structuredClone(pluginConfig),
        },
      },
    },
  };
  const command = (name) => {
    const chain = {
      argument: () => chain,
      requiredOption: () => chain,
      option: () => chain,
      description: () => chain,
      action(handler) {
        actions.set(name, handler);
        return chain;
      },
    };
    return chain;
  };
  plugin.register({
    pluginConfig: structuredClone(pluginConfig),
    config: structuredClone(draft),
    logger: {
      info: (message) => info.push(message),
      warn: (message) => warnings.push(message),
    },
    runtime: {
      config: {
        async mutateConfigFile({ afterWrite, mutate }) {
          afterWrites.push(afterWrite);
          await mutate(draft);
          return { nextConfig: draft };
        },
      },
      system: {
        async runCommandWithTimeout(argv) {
          commands.push(argv.join(" "));
          return runCommand ? runCommand(argv) : { code: 0, termination: "exit" };
        },
      },
    },
    registerCli(register) {
      register({
        program: { command: () => ({ command, description() { return this; } }) },
        config: draft,
      });
    },
    on: (name, handler) => hooks.set(name, handler),
  });
  return { hooks, actions, warnings, info, afterWrites, commands, draft };
}

const agentCtx = (agentId = M.nativeAgent, runId = M.runId) => ({
  agentId,
  runId,
  sessionKey: M.sessionKey,
  sessionId: M.sessionId,
  channelId: M.channel,
  messageProvider: M.channel,
  trigger: "user",
});

const modelEvent = (runId = M.runId, extra = {}) => ({
  runId,
  callId: M.callId,
  sessionKey: M.sessionKey,
  sessionId: M.sessionId,
  provider: "stub",
  model: "stub",
  ...extra,
});

const messages = () => [
  { role: "system", content: "SYSTEM-MARKER" },
  { role: "user", content: M.userInput },
  { role: "assistant", content: [{ type: "tool_use", input: { q: M.toolArgs } }] },
  { role: "tool", content: M.toolResult },
  { role: "assistant", content: `Here you go: ${M.reply}` },
];

function countingMessages(list = messages()) {
  const counter = { reads: 0 };
  const proxy = new Proxy(list, {
    get(target, property, receiver) {
      counter.reads += 1;
      return Reflect.get(target, property, receiver);
    },
  });
  return { proxy, counter };
}

async function driveAllHooks(harness) {
  await harness.hooks.get("gateway_start")({ port: M.port }, { port: M.port });
  harness.hooks.get("model_call_started")(modelEvent(), agentCtx());
  harness.hooks.get("model_call_started")(modelEvent(), agentCtx());
  harness.hooks.get("before_tool_call")(
    { toolName: M.toolName, params: { q: M.toolArgs }, runId: M.runId, toolCallId: M.toolCallId },
    { ...agentCtx(), toolName: M.toolName, toolCallId: M.toolCallId },
  );
  harness.hooks.get("after_tool_call")(
    {
      toolName: M.toolName,
      params: { q: M.toolArgs },
      runId: M.runId,
      toolCallId: M.toolCallId,
      result: M.toolResult,
      error: `boom ${M.toolArgs}`,
      durationMs: 1234,
    },
    { ...agentCtx(), toolName: M.toolName, toolCallId: M.toolCallId },
  );
  harness.hooks.get("model_call_ended")(
    modelEvent(M.runId, { durationMs: 10, outcome: "completed" }),
    agentCtx(),
  );
  await harness.hooks.get("agent_end")?.(
    { runId: M.runId, success: true, durationMs: 99, messages: messages() },
    agentCtx(),
  );
  harness.hooks.get("message_sending")(
    { to: M.channel, content: M.reply },
    { channelId: M.channel, sessionKey: M.sessionKey, conversationId: M.channel },
  );
  harness.hooks.get("message_sent")(
    { to: M.channel, content: M.reply, success: false, error: `fail ${M.reply}`, runId: M.runId, sessionKey: M.sessionKey },
    { channelId: M.channel, sessionKey: M.sessionKey },
  );
  await harness.hooks.get("gateway_stop")({ reason: M.stopReason }, { port: M.port });
}

function assertNoPrivateValues(raw, label) {
  for (const [kind, value] of Object.entries(M)) {
    if (kind === "nativeAgent") continue;
    assert.equal(raw.includes(String(value)), false, `${label}: ${kind}`);
  }
  for (const value of ["SYSTEM-MARKER", "boom", "fail "]) {
    assert.equal(raw.includes(value), false, `${label}: ${value}`);
  }
}

function assertNoForbiddenFields(value, label) {
  const visit = (node) => {
    if (typeof node !== "object" || node === null) return;
    for (const [key, child] of Object.entries(node)) {
      assert.equal(FORBIDDEN_FIELDS.includes(key), false, `${label}: field ${key}`);
      visit(child);
    }
  };
  visit(value);
}

test("server mode sends only allowlisted fields for every hook", async () => {
  for (const preview of [false, true]) {
    const site = await startDouble((entry) =>
      entry.path === "/api/runtime/reply-consent"
        ? { body: JSON.stringify({ enabled: true }) }
        : undefined,
    );
    try {
      const harness = createHarness(
        siteConfig(site.origin, preview ? { shareAssistantMessages: true } : {}),
        { conversationAccess: preview },
      );
      await driveAllHooks(harness);
      const events = site.events();
      const hooks = events.map(({ json }) => json.hook);
      assert.deepEqual(
        [...new Set(hooks)].sort(),
        [
          "after_tool_call",
          ...(preview ? ["agent_end"] : []),
          "before_agent_run",
          "before_tool_call",
          "gateway_start",
          "gateway_stop",
          "message_sending",
          "message_sent",
        ],
      );
      // Two model calls and a tool call of one run: one start.
      assert.equal(hooks.filter((hook) => hook === "before_agent_run").length, 1);
      for (const { raw, json, authorization } of events) {
        assert.equal(json.bridgeVersion, 2);
        assert.deepEqual(
          Object.keys(json).sort(),
          [
            "adapterVersion",
            "bridgeEventId",
            "bridgeVersion",
            "data",
            "hook",
            "kind",
            "nativeAgentId",
            "observedAt",
            "provider",
            "runtimeInstanceId",
          ],
        );
        assert.match(json.bridgeEventId, /^openclaw:[0-9a-f-]{36}:\d+$/);
        assert.equal(json.adapterVersion, "2.4.0");
        assertNoForbiddenFields(json, json.hook);
        if (json.data.messageContent === undefined) assertNoPrivateValues(raw, json.hook);
        if (json.nativeAgentId === M.nativeAgent) {
          assert.equal(authorization, `Bearer ${tokenA}`);
          assert.equal(json.runtimeInstanceId, "rt-paired");
        }
      }
      const byHook = (hook) => events.filter(({ json }) => json.hook === hook).map(({ json }) => json.data);
      assert.deepEqual(byHook("before_tool_call"), [{ toolCategory: "research" }]);
      assert.deepEqual(byHook("after_tool_call"), [{ toolCategory: "research", error: "tool_failed" }]);
      assert.deepEqual(byHook("message_sent"), [{ success: false, error: "message_failed" }]);
      assert.deepEqual(byHook("message_sending"), [{}]);
      assert.equal(byHook("gateway_start").every((data) => Object.keys(data).length === 0), true);
      assert.equal(byHook("gateway_stop").every((data) => Object.keys(data).length === 0), true);
      const ends = byHook("agent_end");
      if (preview) {
        assert.deepEqual(ends, [{ success: true, messageContent: `Here you go: ${M.reply}` }]);
        assert.equal(harness.hooks.has("agent_end"), true);
      } else {
        // Without agent_end the run has not settled before gateway_stop.
        assert.deepEqual(ends, []);
        assert.equal(harness.hooks.has("agent_end"), false);
      }
      for (const consent of site.consents()) {
        assertNoPrivateValues(consent.raw, "consent");
        assert.deepEqual(Object.keys(consent.json).sort(), [
          "nativeAgentId",
          "observedAt",
          "provider",
          "runtimeInstanceId",
        ]);
      }
      assert.equal(harness.hooks.has("before_agent_start"), false);
    } finally {
      await site.close();
    }
  }
});

test("static mode sends only allowlisted fields and never previews", async () => {
  const site = await startDouble((entry) =>
    entry.path === "/api/runtime/reply-consent" ? { body: JSON.stringify({ enabled: true }) } : undefined,
  );
  try {
    const harness = createHarness(
      {
        endpoint: `${site.origin}/api/openclaw/events`,
        allowCustomEndpoint: true,
        identityMode: "static",
        token: "legacy-internal-global-token",
        agentMap: { [M.nativeAgent]: "classroom-agent" },
        shareAssistantMessages: true,
      },
      { conversationAccess: true },
    );
    await driveAllHooks(harness);
    const events = site.events();
    assert.ok(events.length >= 5);
    for (const { raw, json } of events) {
      assert.equal(json.bridgeVersion, 1);
      assertNoForbiddenFields(json, json.hook);
      assertNoPrivateValues(raw, json.hook);
      assert.equal(json.data.messageContent, undefined);
      for (const key of Object.keys(json)) {
        assert.equal(
          ["bridgeVersion", "kind", "bridgeEventId", "hook", "classroomAgentId", "observedAt", "nativeAgentId", "data"].includes(key),
          true,
          key,
        );
      }
    }
    assert.equal(site.consents().length, 0);
  } finally {
    await site.close();
  }
});

test("tool names map to the server's four categories", async () => {
  const site = await startDouble();
  try {
    const harness = createHarness(siteConfig(site.origin));
    const cases = {
      slack_send_message: "sync",
      apply_patch: "write",
      write_file: "write",
      web_search: "research",
      read: "research",
      exec: "execute",
      [M.toolName]: "research",
    };
    for (const toolName of Object.keys(cases)) {
      harness.hooks.get("before_tool_call")({ toolName, params: {} }, { agentId: M.nativeAgent });
    }
    await harness.hooks.get("gateway_stop")({});
    const sent = site.events().filter(({ json }) => json.hook === "before_tool_call");
    assert.deepEqual(sent.map(({ json }) => json.data.toolCategory), Object.values(cases));
  } finally {
    await site.close();
  }
});

test("duplicate run starts merge per Agent and run; distinct runs never merge", async () => {
  const site = await startDouble();
  try {
    const harness = createHarness(siteConfig(site.origin));
    const start = (agentId, runId) =>
      harness.hooks.get("model_call_started")(modelEvent(runId), agentCtx(agentId, runId));
    start(M.nativeAgent, "run-1");
    start(M.nativeAgent, "run-1");
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {}, runId: "run-1" }, agentCtx(M.nativeAgent, "run-1"));
    start(M.nativeAgent, "run-2"); // parallel run of the same Agent, same session
    start("other", "run-1"); // same run ID on another Agent
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {}, runId: "run-3" }, agentCtx(M.nativeAgent, "run-3"));
    await harness.hooks.get("gateway_stop")({});
    const starts = site
      .events()
      .filter(({ json }) => json.hook === "before_agent_run")
      .map(({ json }) => json.nativeAgentId);
    assert.deepEqual(starts, [M.nativeAgent, M.nativeAgent, "other", M.nativeAgent]);
  } finally {
    await site.close();
  }
});

test("retries reuse the same bridgeEventId", async () => {
  let attempts = 0;
  const site = await startDouble((entry) => {
    if (entry.path !== "/api/openclaw/events" || entry.json?.hook !== "before_tool_call") return undefined;
    attempts += 1;
    return attempts === 1 ? { status: 503, body: "SERVER-BODY-MARKER" } : undefined;
  });
  try {
    const harness = createHarness(siteConfig(site.origin));
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, { agentId: M.nativeAgent });
    await harness.hooks.get("gateway_stop")({});
    const tools = site.events().filter(({ json }) => json.hook === "before_tool_call");
    assert.equal(tools.length, 2);
    assert.equal(tools[0].json.bridgeEventId, tools[1].json.bridgeEventId);
  } finally {
    await site.close();
  }
});

test("without agent_end a run ends after it settles, never on the first model call end", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  try {
    const harness = createHarness({
      credentials: { "openclaw:main": tokenA },
      credentialRuntimeInstanceIds: { "openclaw:main": "rt" },
    });
    const ctx = { agentId: "main", runId: "r1" };
    const ends = () => sent.filter(({ hook }) => hook === "agent_end").map(({ data }) => data);
    const flush = async () => {
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
    };
    harness.hooks.get("model_call_started")(modelEvent("r1"), ctx);
    harness.hooks.get("model_call_ended")(modelEvent("r1", { outcome: "completed" }), ctx);
    mock.timers.tick(9_000);
    // The model asked for a tool: the run continues.
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {}, runId: "r1" }, ctx);
    mock.timers.tick(20_000);
    await flush();
    assert.deepEqual(ends(), []);
    harness.hooks.get("after_tool_call")({ toolName: "exec", params: {}, runId: "r1" }, ctx);
    harness.hooks.get("model_call_started")(modelEvent("r1"), ctx);
    harness.hooks.get("model_call_ended")(modelEvent("r1", { outcome: "completed" }), ctx);
    mock.timers.tick(9_999);
    await flush();
    assert.deepEqual(ends(), []);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual(ends(), [{ success: true }]);
    assert.equal(sent.filter(({ hook }) => hook === "before_agent_run").length, 1);

    // A failed last model call ends the run as failed.
    harness.hooks.get("model_call_started")(modelEvent("r2"), { agentId: "main", runId: "r2" });
    harness.hooks.get("model_call_ended")(
      modelEvent("r2", { outcome: "error", failureKind: "timeout" }),
      { agentId: "main", runId: "r2" },
    );
    mock.timers.tick(30_000);
    await flush();
    // Hosts retry failed calls with backoff: a retry keeps the same run open.
    assert.equal(ends().length, 1);
    harness.hooks.get("model_call_started")(modelEvent("r2"), { agentId: "main", runId: "r2" });
    harness.hooks.get("model_call_ended")(
      modelEvent("r2", { outcome: "error", failureKind: "timeout" }),
      { agentId: "main", runId: "r2" },
    );
    mock.timers.tick(44_999);
    await flush();
    assert.equal(ends().length, 1);
    mock.timers.tick(1);
    await flush();
    assert.deepEqual(ends().at(-1), { success: false, error: "agent_failed" });
    assert.equal(sent.filter(({ hook }) => hook === "before_agent_run").length, 2);

    // Tracking is bounded: the oldest of 300 open runs is forgotten.
    for (let index = 0; index < 300; index += 1) {
      harness.hooks.get("model_call_started")(modelEvent(`bulk-${index}`), { agentId: "main", runId: `bulk-${index}` });
    }
    harness.hooks.get("model_call_ended")(modelEvent("bulk-0", { outcome: "completed" }), { agentId: "main", runId: "bulk-0" });
    harness.hooks.get("model_call_ended")(modelEvent("bulk-299", { outcome: "completed" }), { agentId: "main", runId: "bulk-299" });
    const before = ends().length;
    mock.timers.tick(10_000);
    await harness.hooks.get("gateway_stop")({});
    assert.equal(ends().length, before + 1);
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
});

test("with previews off the message text is never read", async () => {
  const site = await startDouble((entry) =>
    entry.path === "/api/runtime/reply-consent" ? { body: JSON.stringify({ enabled: true }) } : undefined,
  );
  try {
    for (const config of [{}, { shareAssistantMessages: false }]) {
      const harness = createHarness(siteConfig(site.origin, config), { conversationAccess: true });
      assert.equal(harness.hooks.has("agent_end"), false);
      const { proxy, counter } = countingMessages();
      await harness.hooks.get("agent_end")?.({ success: true, messages: proxy }, agentCtx());
      await harness.hooks.get("gateway_stop")({});
      assert.equal(counter.reads, 0);
    }
    assert.equal(site.consents().length, 0);
  } finally {
    await site.close();
  }
});

const responseLimit = 64 * 1024;

function pairingHarness() {
  return createHarness({ runtimeInstanceId: "rt-test" });
}

function requestPair(harness) {
  return harness.actions.get("pair")("PAIR-CODE", { agent: M.nativeAgent });
}

test("oversized declared and unsuccessful responses are cancelled before the first read", async (t) => {
  for (const [status, expected] of [[200, /64 KiB/], [401, /HTTP 401/]]) {
    let pulls = 0;
    let cancelled = false;
    let signal;
    const mockFetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({
        pull(controller) {
          pulls++;
          controller.close();
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), {
        status,
        headers: { "content-length": String(responseLimit + 1) },
      });
    });
    await assert.rejects(requestPair(pairingHarness()), expected);
    assert.equal(mockFetch.mock.callCount(), 1);
    assert.equal(pulls, 0);
    assert.equal(cancelled, true);
    assert.equal(signal.aborted, true);
    mockFetch.mock.restore();
  }
});

test("pairing stops at the first excess byte with missing or understated lengths", async (t) => {
  for (const headers of [{}, { "content-length": "10" }]) {
    let reads = 0;
    let cancelled = false;
    let signal;
    const mockFetch = t.mock.method(globalThis, "fetch", async (_url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({
        pull(controller) {
          reads++;
          if (reads === 1) controller.enqueue(new Uint8Array(responseLimit));
          else if (reads === 2) controller.enqueue(Uint8Array.of(32));
          else controller.close();
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { headers });
    });
    const harness = pairingHarness();
    await assert.rejects(requestPair(harness), /64 KiB/);
    assert.equal(mockFetch.mock.callCount(), 1);
    assert.equal(reads, 2);
    assert.equal(cancelled, true);
    assert.equal(signal.aborted, true);
    assert.equal(harness.draft.plugins.entries.kirara.config.credentials, undefined);
    mockFetch.mock.restore();
  }
});

test("event delivery accepts exactly 64 KiB, rejects one extra byte and keeps draining", async (t) => {
  const json = JSON.stringify({ ignored: "pending_binding", label: "教室" });
  const exact = Buffer.from(json + " ".repeat(responseLimit - Buffer.byteLength(json)));
  const split = exact.indexOf("教") + 1;
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (JSON.parse(init.body).hook !== "before_tool_call") return new Response(null, { status: 204 });
    count++;
    if (count === 2) return new Response(Buffer.concat([exact, Buffer.from(" ")]));
    if (count === 3) return Response.json({ ok: true });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(exact.subarray(0, split));
        controller.enqueue(exact.subarray(split));
        controller.close();
      },
    }), { headers: { "content-length": String(responseLimit) } });
  });
  const harness = slowHarness();
  for (let n = 0; n < 3; n++) {
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, agentCtx());
  }
  await harness.hooks.get("gateway_stop")({});
  assert.equal(count, 3);
  assert.equal(harness.warnings.filter(line => line.includes("waiting for server binding")).length, 1);
  assert.equal(harness.warnings.filter(line => line.includes("response_too_large")).length, 1);
});

test("discovery cannot migrate a credential on an oversized acknowledgement", async (t) => {
  const harness = createHarness({ token: tokenA, runtimeInstanceId: "rt-test" },
    { agents: { list: [{ id: M.nativeAgent }] } });
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ ok: true, padding: "a".repeat(responseLimit) })));
  const originalWrite = process.stdout.write;
  try {
    process.stdout.write = (value, ...rest) =>
      typeof value === "string" ? true : originalWrite.call(process.stdout, value, ...rest);
    await harness.actions.get("migrate")({ json: true });
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.match(String(fetchMock.mock.calls[0].arguments[0]), /agents\/discover$/);
  const config = harness.draft.plugins.entries.kirara.config;
  assert.ok(config.token === tokenA);
  assert.equal(config.credentials, undefined);
});

test("previews check consent first and stay off on every failure", async () => {
  const modes = {
    denied: () => ({ body: JSON.stringify({ enabled: false }) }),
    oversized: () => ({ body: JSON.stringify({ enabled: true, padding: "界".repeat(24000) }) }),
    compressed: () => {
      const body = gzipSync(JSON.stringify({ enabled: true, padding: "a".repeat(responseLimit) }));
      assert.ok(body.length < responseLimit);
      return { body, headers: { "content-encoding": "gzip", "content-length": String(body.length) } };
    },
    stringTrue: () => ({ body: JSON.stringify({ enabled: "true" }) }),
    badJson: () => ({ body: "{not json" }),
    serverError: () => ({ status: 500, body: JSON.stringify({ enabled: true }) }),
    redirect: (origin) => ({ status: 302, headers: { location: `${origin}/api/runtime/reply-consent-2` } }),
    otherAgent: () => ({ body: JSON.stringify({ enabled: true, nativeAgentId: "other" }) }),
    timeout: async () => {
      // Longer than the 8 s consent limit.
      await new Promise((resolve) => setTimeout(resolve, 8_200));
      return { body: JSON.stringify({ enabled: true }) };
    },
  };
  for (const [mode, respond] of Object.entries(modes)) {
    let origin = "";
    const site = await startDouble((entry) =>
      entry.path === "/api/runtime/reply-consent" ? respond(origin) : undefined,
    );
    origin = site.origin;
    try {
      const harness = createHarness(siteConfig(site.origin, { shareAssistantMessages: true }), {
        conversationAccess: true,
      });
      const { proxy, counter } = countingMessages();
      await harness.hooks.get("agent_end")({ runId: "r", success: true, messages: proxy }, agentCtx());
      await harness.hooks.get("gateway_stop")({});
      assert.equal(counter.reads, 0, mode);
      const ends = site.events().filter(({ json }) => json.hook === "agent_end");
      assert.equal(ends.length, 1, mode);
      assert.deepEqual(ends[0].json.data, { success: true }, mode);
      assert.equal(site.requests.some(({ path }) => path === "/api/runtime/reply-consent-2"), false);
    } finally {
      await site.close();
    }
  }
});

test("allowed previews are the final reply only, shortened, and skip secrets", async () => {
  const site = await startDouble((entry) =>
    entry.path === "/api/runtime/reply-consent" ? { body: JSON.stringify({ enabled: true }) } : undefined,
  );
  const cases = [
    [messages(), `Here you go: ${M.reply}`],
    [[{ role: "assistant", content: "🦊".repeat(300) }], "🦊".repeat(280)],
    [[{ role: "assistant", content: "   " }], undefined],
    [[{ role: "user", content: M.userInput }], undefined],
    [[{ role: "assistant", content: `your key is ${tokenB}` }], undefined],
    [[{ role: "assistant", content: "use sk-live1234567890abcdef please" }], undefined],
    [[{ role: "assistant", content: "ghp_abcdefghijklmnopqrstu1234" }], undefined],
    [[{ role: "assistant", content: "password: hunter2" }], undefined],
    [[{ role: "assistant", content: "密码：abc123" }], undefined],
    [[{ role: "assistant", content: "-----BEGIN OPENSSH PRIVATE KEY-----" }], undefined],
    [[{ role: "assistant", content: `hash ${"ab12".repeat(10)}` }], undefined],
    [[{ role: "assistant", content: `${"x".repeat(279)} then ${"Q".repeat(45)}` }], undefined],
  ];
  try {
    for (const [list, expected] of cases) {
      const harness = createHarness(siteConfig(site.origin, { shareAssistantMessages: true }), {
        conversationAccess: true,
      });
      await harness.hooks.get("agent_end")({ success: true, messages: list }, agentCtx());
      await harness.hooks.get("gateway_stop")({});
      const end = site.events().filter(({ json }) => json.hook === "agent_end").at(-1);
      assert.equal(end.json.data.messageContent, expected);
      assert.equal(end.raw.includes(M.userInput), false);
      assert.equal(end.raw.includes("ockg_rt_"), false);
    }
    // A failed run never carries a preview and never asks for consent.
    const before = site.consents().length;
    const harness = createHarness(siteConfig(site.origin, { shareAssistantMessages: true }));
    const { proxy, counter } = countingMessages();
    await harness.hooks.get("agent_end")({ success: false, error: M.userInput, messages: proxy }, agentCtx());
    await harness.hooks.get("gateway_stop")({});
    assert.equal(counter.reads, 0);
    assert.equal(site.consents().length, before);
    assert.deepEqual(
      site.events().filter(({ json }) => json.hook === "agent_end").at(-1).json.data,
      { success: false, error: "agent_failed" },
    );
    for (const consent of site.consents()) assertNoPrivateValues(consent.raw, "consent");
  } finally {
    await site.close();
  }
});

test("consent is checked again before every retry; a revoked preview is dropped", async () => {
  let consentCalls = 0;
  let endAttempts = 0;
  const site = await startDouble((entry) => {
    if (entry.path === "/api/runtime/reply-consent") {
      consentCalls += 1;
      return { body: JSON.stringify({ enabled: consentCalls <= 2 }) };
    }
    if (entry.json?.hook === "agent_end") {
      endAttempts += 1;
      if (endAttempts === 1) return { status: 503 };
    }
    return undefined;
  });
  try {
    const harness = createHarness(siteConfig(site.origin, { shareAssistantMessages: true }));
    await harness.hooks.get("agent_end")({ success: true, messages: messages() }, agentCtx());
    await harness.hooks.get("gateway_stop")({});
    const ends = site.events().filter(({ json }) => json.hook === "agent_end");
    assert.equal(ends.length, 2);
    assert.equal(ends[0].json.data.messageContent, `Here you go: ${M.reply}`);
    assert.equal(ends[1].json.data.messageContent, undefined);
    assert.equal(ends[0].json.bridgeEventId, ends[1].json.bridgeEventId);
    assert.equal(consentCalls, 3);
  } finally {
    await site.close();
  }
});

test("all requests use one site; failures log only a category", async () => {
  const site = await startDouble((entry) =>
    entry.path === "/api/openclaw/events" ? { status: 500, body: "SERVER-BODY-MARKER" } : undefined,
  );
  try {
    const harness = createHarness(siteConfig(site.origin, { shareAssistantMessages: true }));
    await harness.hooks.get("gateway_start")({ port: M.port });
    await harness.hooks.get("agent_end")({ success: true, messages: messages() }, agentCtx());
    await harness.hooks.get("gateway_stop")({});
    assert.ok(site.requests.length > 0);
    const logs = [...harness.warnings, ...harness.info].join("\n");
    assert.match(logs, /delivery failed: http_5xx \(failed deliveries since start: \d+\)/);
    assert.equal(logs.includes("SERVER-BODY-MARKER"), false);
    assert.equal(logs.includes("ockg_rt_"), false);
    assert.equal(logs.includes(M.reply), false);
    assert.equal(logs.includes(site.origin), false);
  } finally {
    await site.close();
  }
});

test("nothing is sent after unpair or gateway_stop, including queued retries", async () => {
  let attempts = 0;
  const site = await startDouble((entry) => {
    if (entry.path !== "/api/openclaw/events") return undefined;
    attempts += 1;
    return attempts === 1 ? { status: 503 } : undefined;
  });
  const originalWrite = process.stdout.write;
  process.stdout.write = (value, ...rest) =>
    typeof value === "string" ? true : originalWrite.call(process.stdout, value, ...rest);
  try {
    const harness = createHarness(siteConfig(site.origin));
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, { agentId: M.nativeAgent });
    // Wait for the first failed attempt, then unpair during the retry delay.
    while (attempts === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await harness.actions.get("unpair")({ agent: M.nativeAgent });
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, { agentId: M.nativeAgent });
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, { agentId: "other" });
    await harness.hooks.get("gateway_stop")({});
    const mine = site.events().filter(({ json }) => json.nativeAgentId === M.nativeAgent);
    assert.equal(mine.length, 1);
    assert.equal(site.events().some(({ json }) => json.nativeAgentId === "other"), true);
    const count = site.requests.length;
    harness.hooks.get("before_tool_call")({ toolName: "exec", params: {} }, { agentId: "other" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(site.requests.length, count);
  } finally {
    process.stdout.write = originalWrite;
    await site.close();
  }
});

test("status is read-only; apply explains the restart and runs fixed commands once", async () => {
  const originalWrite = process.stdout.write;
  const output = [];
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);
  try {
    const harness = createHarness(siteConfig("https://kirara.ing", { endpoint: undefined }));
    const before = structuredClone(harness.draft);
    await harness.actions.get("status")({ json: true });
    await harness.actions.get("status")({});
    assert.deepEqual(harness.draft, before);
    assert.equal(harness.afterWrites.length, 0);
    assert.equal(harness.commands.length, 0);

    output.length = 0;
    await harness.actions.get("apply")({ dryRun: true });
    assert.equal(harness.commands.length, 0);
    assert.match(output.join(""), /Why restart:/);
    assert.match(output.join(""), /pauses every Agent on this Gateway/);

    const failing = createHarness(siteConfig("https://kirara.ing", { endpoint: undefined }), {
      runCommand: () => ({ code: 1, termination: "exit" }),
    });
    await failing.actions.get("apply")({ json: true });
    assert.deepEqual(failing.commands, ["openclaw gateway restart"]);
    assert.equal(failing.afterWrites.every(({ mode }) => mode === "none"), true);

    const ok = createHarness(siteConfig("https://kirara.ing", { endpoint: undefined }));
    await ok.actions.get("apply")({ json: true });
    assert.deepEqual(ok.commands, [
      "openclaw gateway restart",
      "openclaw gateway status --deep --require-rpc --json",
    ]);
  } finally {
    process.stdout.write = originalWrite;
  }
});

test("upgrading a beta.3 config keeps the site and leaves previews off", async () => {
  const beta3 = {
    endpoint: "https://kirara.ing/api/openclaw/events",
    credentials: { "openclaw:main": tokenA },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt" },
    runtimeInstanceId: "rt",
    identityMode: "server",
    gatewayActivation: { state: "applied" },
    unrelatedSetting: "kept",
  };
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return Response.json({ ok: true });
  };
  try {
    const harness = createHarness(beta3);
    assert.equal(harness.hooks.has("agent_end"), false);
    await harness.hooks.get("gateway_start")({ port: 1 });
    await harness.hooks.get("gateway_stop")({});
    const config = harness.draft.plugins.entries.kirara.config;
    assert.equal(config.endpoint, beta3.endpoint);
    assert.equal(config.shareAssistantMessages, undefined);
    assert.equal(config.unrelatedSetting, "kept");
    assert.deepEqual(config.credentialOrigins, { "openclaw:main": "https://kirara.ing" });
    assert.equal(harness.afterWrites.length, 1);
    assert.equal(harness.afterWrites[0].mode, "none");
    assert.equal(urls.every((url) => url === beta3.endpoint), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("model-call hooks without ctx.agentId use the Agent named in the session key", async () => {
  const site = await startDouble();
  try {
    const harness = createHarness(siteConfig(site.origin));
    const noAgent = (sessionKey, runId) => ({ runId, sessionKey, sessionId: M.sessionId });
    harness.hooks.get("model_call_started")(
      modelEvent("r-old-host", { sessionKey: `agent:${M.nativeAgent}:${M.channel}` }),
      noAgent(`agent:${M.nativeAgent}:${M.channel}`, "r-old-host"),
    );
    // Not a configured Agent: never attributed to anyone.
    harness.hooks.get("model_call_started")(
      modelEvent("r-unknown", { sessionKey: "agent:stranger:x" }),
      noAgent("agent:stranger:x", "r-unknown"),
    );
    harness.hooks.get("model_call_started")(modelEvent("r-nokey", { sessionKey: undefined }), { runId: "r-nokey" });
    await harness.hooks.get("gateway_stop")({});
    const starts = site.events().filter(({ json }) => json.hook === "before_agent_run");
    assert.deepEqual(starts.map(({ json }) => json.nativeAgentId), [M.nativeAgent]);
    assert.equal(starts[0].raw.includes(M.channel), false);
  } finally {
    await site.close();
  }
});

test("Agents keyed in agents.entries (newer OpenClaw) can pair and report status", async () => {
  const site = await startDouble((entry) =>
    entry.path === "/api/runtime/enrollments/pair"
      ? {
          body: JSON.stringify({
            ok: true,
            pairing: {
              provider: "openclaw",
              nativeAgentId: "keyed",
              credential: { token: tokenB, tokenType: "Bearer" },
            },
          }),
        }
      : undefined,
  );
  const originalWrite = process.stdout.write;
  const originalErr = process.stderr.write;
  const output = [];
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);
  process.stderr.write = () => true;
  try {
    const harness = createHarness(
      { endpoint: `${site.origin}/api/openclaw/events`, allowCustomEndpoint: true },
      { agents: { entries: { keyed: { name: "Keyed Agent" } } } },
    );
    await harness.actions.get("pair")("PAIR-CODE", { agent: "keyed" });
    const pair = site.requests.find(({ path }) => path === "/api/runtime/enrollments/pair");
    assert.equal(pair.json.discovery.profileDraft.displayName, "Keyed Agent");
    output.length = 0;
    await harness.actions.get("status")({ json: true });
    const status = JSON.parse(output.join(""));
    assert.deepEqual(
      status.credentials.map(({ nativeAgentId, configuredAgent, site: pinned }) => [nativeAgentId, configuredAgent, pinned]),
      [["keyed", true, "pinned"]],
    );
  } finally {
    process.stdout.write = originalWrite;
    process.stderr.write = originalErr;
    await site.close();
  }
});

// Slow cross-border links: fetch doubles that answer after a delay and honour aborts.
function delayedFetch(respond) {
  const calls = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const outcome = respond(body, calls);
    if (outcome.fail) throw new TypeError("fetch failed");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json({ ok: true })), outcome.delayMs ?? 0);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
  };
  return { fetch, calls };
}

const slowHarness = () =>
  createHarness({
    credentials: { [`openclaw:${M.nativeAgent}`]: tokenA },
    credentialRuntimeInstanceIds: { [`openclaw:${M.nativeAgent}`]: "rt" },
  });

async function advance(totalMs, stepMs = 250) {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    mock.timers.tick(stepMs);
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  }
}

test("a site that answers after several seconds still receives the event once", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const double = delayedFetch(() => ({ delayMs: 6_000 }));
  globalThis.fetch = double.fetch;
  try {
    const harness = slowHarness();
    void harness.hooks.get("gateway_start")({});
    await advance(7_000);
    const starts = double.calls.filter(({ hook }) => hook === "gateway_start");
    assert.equal(starts.length, 1);
    assert.deepEqual(harness.warnings.filter((line) => line.includes("delivery failed")), []);
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
});

test("oversized Gateway start responses do not trigger immediate or delayed retries", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(new Uint8Array(responseLimit + 1)));
  const harness = slowHarness();
  void harness.hooks.get("gateway_start")({});
  await advance(5_000);
  await advance(180_000, 5_000);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(harness.warnings.filter(line => line.includes("response_too_large")).length, 1);
});

test("an undelivered Gateway start is sent again later with the same event ID", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const double = delayedFetch((_body, calls) => ({ fail: calls.length <= 3 }));
  globalThis.fetch = double.fetch;
  try {
    const harness = slowHarness();
    void harness.hooks.get("gateway_start")({});
    await advance(5_000);
    assert.equal(double.calls.length, 3);
    await advance(29_000);
    assert.equal(double.calls.length, 3);
    await advance(2_000);
    assert.equal(double.calls.length, 4);
    const ids = new Set(double.calls.map(({ bridgeEventId }) => bridgeEventId));
    assert.equal(ids.size, 1);
    // Delivered: nothing more is scheduled.
    await advance(150_000, 5_000);
    assert.equal(double.calls.length, 4);
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
});

test("Gateway stop stays bounded when the site hangs and cancels later resends", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const double = delayedFetch((body) =>
    body.hook === "gateway_start" ? { fail: true } : { delayMs: 60_000 },
  );
  globalThis.fetch = double.fetch;
  try {
    const harness = slowHarness();
    void harness.hooks.get("gateway_start")({});
    await advance(5_000);
    let stopped = false;
    void harness.hooks.get("gateway_stop")({}).then(() => {
      stopped = true;
    });
    await advance(8_250);
    assert.equal(stopped, true);
    const before = double.calls.length;
    await advance(150_000, 5_000);
    assert.equal(double.calls.filter(({ hook }) => hook === "gateway_start").length, 3);
    assert.equal(double.calls.length, before);
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
});

test("every Agent leaves within the stop budget on a slow site", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const delivered = [];
  const double = delayedFetch((body) => {
    if (body.hook === "gateway_stop") setTimeout(() => delivered.push(body.nativeAgentId), 2_500);
    return { delayMs: 2_500 };
  });
  globalThis.fetch = double.fetch;
  try {
    const ids = ["a1", "a2", "a3"];
    const harness = createHarness(
      {
        credentials: Object.fromEntries(ids.map((id) => [`openclaw:${id}`, tokenA])),
        credentialRuntimeInstanceIds: Object.fromEntries(ids.map((id) => [`openclaw:${id}`, "rt"])),
      },
      { agents: { list: ids.map((id) => ({ id })) } },
    );
    let stopped = false;
    void harness.hooks.get("gateway_stop")({}).then(() => {
      stopped = true;
    });
    await advance(3_000);
    assert.equal(stopped, true);
    assert.deepEqual(delivered.sort(), ids);
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
});
