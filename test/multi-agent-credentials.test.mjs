import assert from "node:assert/strict";
import test from "node:test";

import plugin from "../dist/index.js";

const tokenA = `ockg_rt_${"A".repeat(43)}`;
const tokenB = `ockg_rt_${"B".repeat(43)}`;
const tokenC = `ockg_rt_${"C".repeat(43)}`;
const tokenD = `ockg_rt_${"D".repeat(43)}`;

let runCounter = 0;
// A run starts with its first model call; each call here is a new run.
function startRun(harness, agentId) {
  runCounter += 1;
  harness.hooks.get("model_call_started")(
    { runId: `run-${runCounter}`, callId: "call-1", provider: "stub", model: "stub" },
    { agentId },
  );
}

function commandHarness() {
  const actions = new Map();
  const root = {
    command(name) {
      const command = {
        argument() {
          return this;
        },
        requiredOption() {
          return this;
        },
        option() {
          return this;
        },
        description() {
          return this;
        },
        action(handler) {
          actions.set(name, handler);
          return this;
        },
      };
      return command;
    },
    description() {
      return this;
    },
  };
  return {
    program: {
      command(name) {
        assert.equal(name, "kirara");
        return root;
      },
    },
    action(name) {
      return actions.get(name);
    },
  };
}

function createHarness({
  pluginConfig,
  agents = ["main", "second"],
  draftConfig = structuredClone(pluginConfig),
  runCommand = async () => ({
    stdout: "",
    stderr: "",
    code: 0,
    signal: null,
    killed: false,
    termination: "exit",
  }),
}) {
  const commands = commandHarness();
  const hooks = new Map();
  const warnings = [];
  const info = [];
  const afterWrites = [];
  const draft = {
    agents: {
      list: agents.map((id) => ({ id, name: `${id} Agent` })),
    },
    plugins: {
      entries: {
        "kirara": {
          enabled: true,
          config: structuredClone(draftConfig),
        },
      },
    },
  };
  plugin.register({
    pluginConfig,
    config: {
      agents: {
        list: agents.map((id) => ({ id, name: `${id} Agent` })),
      },
    },
    logger: {
      info(message) {
        info.push(message);
      },
      warn(message) {
        warnings.push(message);
      },
    },
    runtime: {
      config: {
        async mutateConfigFile({ afterWrite, mutate }) {
          afterWrites.push(afterWrite);
          const result = await mutate(draft);
          return { nextConfig: draft, result };
        },
      },
      system: {
        runCommandWithTimeout: runCommand,
      },
    },
    registerCli(register) {
      register({
        program: commands.program,
        config: draft,
      });
    },
    on(name, handler) {
      hooks.set(name, handler);
    },
  });
  return {
    actions: commands,
    afterWrites,
    draft,
    hooks,
    info,
    warnings,
  };
}

function bridgeConfig(harness) {
  return harness.draft.plugins.entries["kirara"].config;
}

function pairingResponse(nativeAgentId, token) {
  return new Response(
    JSON.stringify({
      ok: true,
      pairing: {
        enrollmentId: `enrollment-${nativeAgentId}`,
        status: "pending_parent_confirmation",
        provider: "openclaw",
        nativeAgentId,
        credential: {
          token,
          tokenType: "Bearer",
        },
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

test("pairing, rotation, and unpair update only the selected Agent", async () => {
  const legacyGlobalToken = "legacy-internal-global-token";
  const harness = createHarness({
    pluginConfig: {
      token: legacyGlobalToken,
      credentials: {
        "openclaw:existing": tokenC,
      },
    },
    agents: ["main", "second", "existing"],
  });
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const output = [];
  const issued = new Map([
    ["main", tokenA],
    ["second", tokenB],
  ]);
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    const nativeAgentId = request.discovery.nativeAgentId;
    return pairingResponse(nativeAgentId, issued.get(nativeAgentId));
  };
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    const pair = harness.actions.action("pair");
    await pair("PAIR-MAIN", { agent: "main" });
    await pair("PAIR-SECOND", { agent: "second" });
    issued.set("main", tokenD);
    await pair("ROTATE-MAIN", { agent: "main" });

    assert.deepEqual(bridgeConfig(harness).credentials, {
      "openclaw:existing": tokenC,
      "openclaw:main": tokenD,
      "openclaw:second": tokenB,
    });
    assert.equal(bridgeConfig(harness).token, legacyGlobalToken);
    const { runtimeInstanceId, credentialRuntimeInstanceIds } = bridgeConfig(harness);
    assert.ok(runtimeInstanceId);
    assert.deepEqual(credentialRuntimeInstanceIds, {
      "openclaw:main": runtimeInstanceId,
      "openclaw:second": runtimeInstanceId,
    });

    const unpair = harness.actions.action("unpair");
    await unpair({ agent: "main" });
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }

  assert.deepEqual(bridgeConfig(harness).credentials, {
    "openclaw:existing": tokenC,
    "openclaw:second": tokenB,
  });
  assert.equal(bridgeConfig(harness).token, legacyGlobalToken);
  assert.deepEqual(bridgeConfig(harness).credentialRuntimeInstanceIds, {
    "openclaw:second": bridgeConfig(harness).runtimeInstanceId,
  });
  assert.equal(
    bridgeConfig(harness).gatewayActivation.state,
    "restart_required",
  );
  assert.equal(
    output.join("\n").includes(tokenA) ||
      output.join("\n").includes(tokenB) ||
      output.join("\n").includes(tokenC) ||
      output.join("\n").includes(tokenD),
    false,
  );
});

test("status reports redacted per-Agent presence and restart state", () => {
  const legacyGlobalToken = "legacy-internal-global-token";
  const harness = createHarness({
    pluginConfig: {
      token: legacyGlobalToken,
      credentials: {
        "openclaw:main": tokenA,
        "openclaw:removed-agent": tokenB,
      },
      gatewayActivation: {
        state: "restart_required",
        reason: "credential_updated",
        updatedAt: "2026-07-29T08:00:00.000Z",
      },
    },
    agents: ["main", "second"],
  });
  const originalWrite = process.stdout.write;
  const output = [];
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    const status = harness.actions.action("status");
    status({ json: true });
  } finally {
    process.stdout.write = originalWrite;
  }

  const rendered = output.join("\n");
  const snapshot = JSON.parse(rendered);
  assert.equal(snapshot.gatewayActivation.state, "restart_required");
  assert.equal(snapshot.gatewayActivation.restartRequired, true);
  assert.deepEqual(
    snapshot.credentials.map((credential) => [
      credential.nativeAgentId,
      credential.presence,
      credential.configuredAgent,
    ]),
    [
      ["main", "present", true],
      ["removed-agent", "present", false],
      ["second", "missing", true],
    ],
  );
  assert.equal(snapshot.legacy.globalCompatibility, true);
  assert.equal(snapshot.secretsRedacted, true);
  assert.equal(
    [tokenA, tokenB, legacyGlobalToken].some((secret) =>
      rendered.includes(secret),
    ),
    false,
  );
  assert.equal("token" in snapshot, false);
});

test("Gateway start changes restart_required to applied without requesting another restart", async () => {
  const harness = createHarness({
    pluginConfig: {
      credentials: {
        "openclaw:main": tokenA,
      },
      gatewayActivation: {
        state: "restart_required",
        reason: "credential_updated",
        updatedAt: "2026-07-29T08:00:00.000Z",
      },
    },
    agents: ["main"],
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true }), { status: 202 });

  try {
    await harness.hooks.get("gateway_start")({ port: 18789 });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(bridgeConfig(harness).gatewayActivation.state, "applied");
  assert.equal(
    harness.afterWrites.some(
      ({ mode, reason }) =>
        mode === "none" &&
        reason === "Kirara Gateway activation confirmed",
    ),
    true,
  );
  assert.equal(
    harness.afterWrites.some(({ mode }) => mode === "restart"),
    false,
  );
});

test("apply restarts the Gateway, verifies readiness, and reports applied without secrets", async () => {
  const calls = [];
  const harness = createHarness({
    pluginConfig: {
      credentials: {
        "openclaw:main": tokenA,
      },
      gatewayActivation: {
        state: "restart_required",
        reason: "credential_updated",
        updatedAt: "2026-07-29T08:00:00.000Z",
      },
    },
    agents: ["main"],
    runCommand: async (argv) => {
      calls.push(argv);
      return {
        stdout: `ignored ${tokenA}`,
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        termination: "exit",
      };
    },
  });
  const originalWrite = process.stdout.write;
  const output = [];
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    await harness.actions.action("apply")({ json: true });
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.deepEqual(calls, [
    ["openclaw", "gateway", "restart"],
    [
      "openclaw",
      "gateway",
      "status",
      "--deep",
      "--require-rpc",
      "--json",
    ],
  ]);
  assert.equal(bridgeConfig(harness).gatewayActivation.state, "applied");
  const rendered = output.join("\n");
  const result = JSON.parse(rendered);
  assert.equal(result.gatewayActivation, "applied");
  assert.equal(result.readinessVerified, true);
  assert.equal(result.secretsRedacted, true);
  assert.equal(rendered.includes(tokenA), false);
});

test("apply records a redacted restart_failed result that can be retried safely", async () => {
  const leakedOutput = `gateway debug credential=${tokenB}`;
  const harness = createHarness({
    pluginConfig: {
      credentials: {
        "openclaw:main": tokenA,
        "openclaw:second": tokenB,
      },
      gatewayActivation: {
        state: "restart_required",
        reason: "credential_removed",
        updatedAt: "2026-07-29T08:00:00.000Z",
      },
    },
    runCommand: async () => ({
      stdout: leakedOutput,
      stderr: leakedOutput,
      code: 1,
      signal: null,
      killed: false,
      termination: "exit",
    }),
  });
  const originalWrite = process.stdout.write;
  const output = [];
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    await harness.actions.action("apply")({ json: true });
  } finally {
    process.stdout.write = originalWrite;
  }

  const activation = bridgeConfig(harness).gatewayActivation;
  assert.equal(activation.state, "restart_failed");
  assert.equal(activation.reason, "gateway_restart_failed");
  assert.equal(activation.lastFailure.stage, "restart_command");
  assert.equal(activation.lastFailure.code, "command_failed");
  assert.deepEqual(bridgeConfig(harness).credentials, {
    "openclaw:main": tokenA,
    "openclaw:second": tokenB,
  });
  const rendered = output.join("\n");
  const result = JSON.parse(rendered);
  assert.equal(result.ok, false);
  assert.equal(result.retryCommand, "openclaw kirara apply");
  assert.equal(result.secretsRedacted, true);
  assert.equal(
    [tokenA, tokenB, leakedOutput].some((secret) =>
      rendered.includes(secret),
    ),
    false,
  );
});

test("apply safely retries a previous restart_failed state and preserves all credentials", async () => {
  const calls = [];
  const harness = createHarness({
    pluginConfig: {
      credentials: {
        "openclaw:main": tokenA,
        "openclaw:second": tokenB,
      },
      gatewayActivation: {
        state: "restart_failed",
        reason: "gateway_restart_failed",
        updatedAt: "2026-07-29T08:00:00.000Z",
        lastFailure: {
          stage: "readiness_probe",
          code: "timeout",
          updatedAt: "2026-07-29T08:00:00.000Z",
        },
      },
    },
    runCommand: async (argv) => {
      calls.push(argv);
      return {
        stdout: "",
        stderr: "",
        code: 0,
        signal: null,
        killed: false,
        termination: "exit",
      };
    },
  });
  const originalWrite = process.stdout.write;
  process.stdout.write = (value, ...rest) =>
    typeof value === "string" ? true : originalWrite.call(process.stdout, value, ...rest);

  try {
    await harness.actions.action("apply")({ json: true });
  } finally {
    process.stdout.write = originalWrite;
  }

  assert.equal(calls.length, 2);
  assert.equal(bridgeConfig(harness).gatewayActivation.state, "applied");
  assert.equal(bridgeConfig(harness).gatewayActivation.lastFailure, undefined);
  assert.deepEqual(bridgeConfig(harness).credentials, {
    "openclaw:main": tokenA,
    "openclaw:second": tokenB,
  });
});

test("HTTP failures are classified without exposing response bodies", async () => {
  const harness = createHarness({
    pluginConfig: {},
    agents: ["main"],
  });
  const leakedBody = `server-debug credential=${tokenA}`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(leakedBody, { status: 401 });

  try {
    const pair = harness.actions.action("pair");
    await assert.rejects(
      () => pair("PAIR-MAIN", { agent: "main" }),
      (error) => {
        assert.equal(error.message.includes("HTTP 401"), true);
        assert.equal(error.message.includes(leakedBody), false);
        assert.equal(error.message.includes(tokenA), false);
        return true;
      },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const [status, expected] of [
  [404, "enrollment or Agent binding was not found"],
  [409, "enrollment or binding state changed"],
]) {
  test(`HTTP ${status} is classified without retrying or exposing the response body`, async () => {
    const harness = createHarness({
      pluginConfig: {},
      agents: ["main"],
    });
    const leakedBody = `server-debug credential=${tokenA}`;
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      return new Response(leakedBody, { status });
    };

    try {
      const pair = harness.actions.action("pair");
      await assert.rejects(
        () => pair("PAIR-MAIN", { agent: "main" }),
        (error) => {
          assert.equal(error.message.includes(`HTTP ${status}`), true);
          assert.equal(error.message.includes(expected), true);
          assert.equal(error.message.includes(leakedBody), false);
          assert.equal(error.message.includes(tokenA), false);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(attempts, 1);
  });
}

for (const [name, failure, expected] of [
  [
    "timeout",
    Object.assign(new Error(`timeout ${tokenA}`), { name: "AbortError" }),
    "request timed out",
  ],
  [
    "network",
    new Error(`DNS or TLS failure ${tokenA}`),
    "network request failed",
  ],
]) {
  test(`${name} failures retry three times and return only safe recovery guidance`, async () => {
    const harness = createHarness({
      pluginConfig: {},
      agents: ["main"],
    });
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async () => {
      attempts += 1;
      throw failure;
    };

    try {
      const pair = harness.actions.action("pair");
      await assert.rejects(
        () => pair("PAIR-MAIN", { agent: "main" }),
        (error) => {
          assert.equal(error.message.includes(expected), true);
          assert.equal(error.message.includes(tokenA), false);
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.equal(attempts, 3);
  });
}

test("lifecycle events use exact credentials and one revoked Agent does not block another", async () => {
  const harness = createHarness({
    pluginConfig: {
      credentialRuntimeInstanceIds: {
        "openclaw:main": "paired-main-instance",
        "openclaw:second": "paired-second-instance",
      },
      credentials: {
        "openclaw:main": tokenA,
        "openclaw:second": tokenB,
      },
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  let mainRevoked = false;
  globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(init.body);
    const authorization = init.headers.authorization;
    requests.push({ payload, authorization });
    if (
      mainRevoked &&
      payload.nativeAgentId === "main" &&
      authorization === `Bearer ${tokenA}`
    ) {
      return new Response("Unauthorized", { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  };

  try {
    startRun(harness, "main");
    startRun(harness, "second");
    await harness.hooks.get("gateway_stop")({ reason: "first drain" });

    const firstEvents = requests.filter(
      ({ payload }) => payload.hook === "before_agent_run",
    );
    assert.deepEqual(
      firstEvents.map(({ payload, authorization }) => [
        payload.nativeAgentId,
        payload.runtimeInstanceId,
        authorization,
      ]),
      [
        ["main", "paired-main-instance", `Bearer ${tokenA}`],
        ["second", "paired-second-instance", `Bearer ${tokenB}`],
      ],
    );

    requests.length = 0;
    mainRevoked = true;
    // gateway_stop ends delivery for this instance until the next start.
    await harness.hooks.get("gateway_start")({ port: 18789 });
    startRun(harness, "main");
    startRun(harness, "second");
    await harness.hooks.get("gateway_stop")({ reason: "revoked drain" });
    assert.equal(
      requests.some(
        ({ payload, authorization }) =>
          payload.hook === "before_agent_run" &&
          payload.nativeAgentId === "second" &&
          authorization === `Bearer ${tokenB}`,
      ),
      true,
    );

    requests.length = 0;
    mainRevoked = false;
    // gateway_stop ends delivery for this instance until the next start.
    await harness.hooks.get("gateway_start")({ port: 18789 });
    startRun(harness, "main");
    await harness.hooks.get("gateway_stop")({ reason: "restored drain" });
    assert.equal(
      requests.some(
        ({ payload, authorization }) =>
          payload.hook === "before_agent_run" &&
          payload.nativeAgentId === "main" &&
          authorization === `Bearer ${tokenA}`,
      ),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a scoped credential is never used as fallback for another Agent", async () => {
  const harness = createHarness({
    pluginConfig: {
      credentials: {
        "openclaw:main": tokenA,
      },
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  };

  try {
    startRun(harness, "second");
    await harness.hooks.get("gateway_stop")({ reason: "drain" });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requests.some(
      (payload) =>
        payload.hook === "before_agent_run" &&
        payload.nativeAgentId === "second",
    ),
    false,
  );
  assert.equal(
    harness.warnings.some((message) =>
      message.includes("without its own credential: second"),
    ),
    true,
  );
});

test("an unmapped beta.2 scoped token is preserved but never sent as an event fallback", async () => {
  const harness = createHarness({
    pluginConfig: {
      token: tokenA,
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      payload: JSON.parse(init.body),
    });
    return new Response("Unauthorized", { status: 401 });
  };

  try {
    await harness.hooks.get("gateway_start")({ port: 18789 });
    startRun(harness, "second");
    await harness.hooks.get("gateway_stop")({ reason: "drain" });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(bridgeConfig(harness).token, tokenA);
  assert.equal(requests.length, 0);
  assert.equal(
    harness.warnings.some((message) =>
      message.includes("beta.2 single credential that is not mapped"),
    ),
    true,
  );
  assert.equal(harness.warnings.join("\n").includes(tokenA), false);
});

test("legacy global token remains isolated and exact scoped credentials take precedence", async () => {
  const globalToken = "legacy-internal-global-token";
  const harness = createHarness({
    pluginConfig: {
      token: globalToken,
      credentialRuntimeInstanceIds: { "openclaw:main": "paired-main-instance" },
      credentials: {
        "openclaw:main": tokenA,
      },
      agentMap: {
        main: "unused-main",
        second: "unused-second",
      },
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    requests.push({
      payload: JSON.parse(init.body),
      authorization: init.headers.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  };

  try {
    await harness.hooks.get("gateway_start")({ port: 18789 });
  } finally {
    globalThis.fetch = originalFetch;
  }

  const authByAgent = Object.fromEntries(
    requests.map(({ payload, authorization }) => [
      payload.nativeAgentId,
      authorization,
    ]),
  );
  assert.equal(authByAgent.main, `Bearer ${tokenA}`);
  assert.equal(authByAgent.second, `Bearer ${globalToken}`);
});

test("beta.2 single credential migrates explicitly without reissue and survives restart", async () => {
  const first = createHarness({
    pluginConfig: {
      token: tokenB,
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const output = [];
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    requests.push({
      url: String(url),
      payload,
      authorization: init.headers.authorization,
    });
    if (String(url).endsWith("/api/runtime/agents/discover")) {
      const matches =
        payload.nativeAgentId === "second" &&
        init.headers.authorization === `Bearer ${tokenB}`;
      return new Response(JSON.stringify({ ok: matches }), {
        status: matches ? 202 : 401,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  };
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    // Gateway start alone no longer migrates anything.
    await first.hooks.get("gateway_start")({ port: 18789 });
    assert.equal(bridgeConfig(first).token, tokenB);
    assert.equal(requests.length, 0);

    await first.actions.action("migrate")({ dryRun: true, json: true });
    assert.equal(requests.length, 0);
    assert.equal(bridgeConfig(first).token, tokenB);

    await first.actions.action("migrate")({ json: true });
    assert.equal(bridgeConfig(first).token, undefined);
    assert.equal(bridgeConfig(first).credentials["openclaw:second"], tokenB);
    assert.equal(
      bridgeConfig(first).credentialRuntimeInstanceIds["openclaw:second"],
      bridgeConfig(first).runtimeInstanceId,
    );
    assert.equal(
      bridgeConfig(first).credentialOrigins["openclaw:second"],
      "https://kirara.ing",
    );
    assert.equal(bridgeConfig(first).gatewayActivation.state, "restart_required");
    assert.equal(first.afterWrites.every(({ mode }) => mode === "none"), true);
    assert.equal(
      first.info.join("\n").includes(tokenB) ||
        first.warnings.join("\n").includes(tokenB) ||
        output.join("").includes(tokenB),
      false,
    );
    assert.equal(JSON.parse(output.at(-1)).singleCredential, "migrated");

    requests.length = 0;
    const migratedConfig = structuredClone(bridgeConfig(first));
    const restarted = createHarness({
      pluginConfig: migratedConfig,
      draftConfig: migratedConfig,
    });
    await restarted.hooks.get("gateway_start")({ port: 18789 });
    assert.equal(
      requests.some(
        ({ url, payload, authorization }) =>
          url.endsWith("/api/openclaw/events") &&
          payload.nativeAgentId === "second" &&
          authorization === `Bearer ${tokenB}`,
      ),
      true,
    );
    assert.equal(
      requests.some(({ url }) =>
        url.endsWith("/api/runtime/agents/discover"),
      ),
      false,
    );
  } finally {
    process.stdout.write = originalWrite;
    globalThis.fetch = originalFetch;
  }
});

test("a pairing and independent Gateways reuse the runtime ID but emit unique event IDs", async () => {
  const cli = createHarness({ pluginConfig: {}, agents: ["main"] });
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    requests.push(payload);
    if (String(url).endsWith("/pair")) return pairingResponse("main", tokenA);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  process.stdout.write = (value, ...rest) =>
    typeof value === "string" ? true : originalWrite.call(process.stdout, value, ...rest);

  try {
    await cli.actions.action("pair")("PAIR", { agent: "main" });
    const pairedId = requests[0].discovery.runtimeInstanceId;
    assert.equal(bridgeConfig(cli).runtimeInstanceId, pairedId);
    assert.equal(bridgeConfig(cli).credentialRuntimeInstanceIds["openclaw:main"], pairedId);
    for (let restart = 0; restart < 2; restart += 1) {
      const gateway = createHarness({ pluginConfig: bridgeConfig(cli), agents: ["main"] });
      await gateway.hooks.get("gateway_start")({ port: 18789 });
    }
    const starts = requests.filter(({ hook }) => hook === "gateway_start");
    assert.equal(starts.length, 2);
    assert.ok(starts.every(({ runtimeInstanceId }) => runtimeInstanceId === pairedId));
    assert.notEqual(starts[0].bridgeEventId, starts[1].bridgeEventId);
  } finally {
    process.stdout.write = originalWrite;
    globalThis.fetch = originalFetch;
  }
});

test("an upgraded scoped credential waits for its original runtime ID without using the global credential", async () => {
  const gateway = createHarness({
    pluginConfig: {
      token: "legacy-global",
      runtimeInstanceId: "new-installation-id",
      credentials: { "openclaw:main": tokenA },
    },
    agents: ["main"],
  });
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const output = [];
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);
  try {
    await gateway.hooks.get("gateway_start")({ port: 18789 });
    await gateway.actions.action("status")({ json: true });
  } finally {
    process.stdout.write = originalWrite;
    globalThis.fetch = originalFetch;
  }
  assert.equal(requestCount, 0);
  assert.equal(JSON.parse(output.join("")).credentials[0].runtimeScope, "migration_required");
  assert.equal(output.join("").includes(tokenA), false);
  assert.equal(bridgeConfig(gateway).credentials["openclaw:main"] === tokenA, true);
});

