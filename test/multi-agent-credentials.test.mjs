import assert from "node:assert/strict";
import test from "node:test";

import plugin from "../dist/index.js";

const tokenA = `ockg_rt_${"A".repeat(43)}`;
const tokenB = `ockg_rt_${"B".repeat(43)}`;
const tokenC = `ockg_rt_${"C".repeat(43)}`;
const tokenD = `ockg_rt_${"D".repeat(43)}`;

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
        assert.equal(name, "kindergarten");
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
        "oc-kindergarten-bridge": {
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
          await mutate(draft);
          return { nextConfig: draft };
        },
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
  return harness.draft.plugins.entries["oc-kindergarten-bridge"].config;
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
  const originalLog = console.log;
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
  console.log = (value) => output.push(String(value));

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

    const unpair = harness.actions.action("unpair");
    await unpair({ agent: "main" });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }

  assert.deepEqual(bridgeConfig(harness).credentials, {
    "openclaw:existing": tokenC,
    "openclaw:second": tokenB,
  });
  assert.equal(bridgeConfig(harness).token, legacyGlobalToken);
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
  const originalLog = console.log;
  const output = [];
  console.log = (value) => output.push(String(value));

  try {
    const status = harness.actions.action("status");
    status({ json: true });
  } finally {
    console.log = originalLog;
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

test("Gateway start changes restart_required to active without requesting another restart", async () => {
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

  assert.equal(bridgeConfig(harness).gatewayActivation.state, "active");
  assert.equal(
    harness.afterWrites.some(
      ({ mode, reason }) =>
        mode === "none" &&
        reason === "OC Kindergarten Gateway activation confirmed",
    ),
    true,
  );
  assert.equal(
    harness.afterWrites.some(({ mode }) => mode === "restart"),
    false,
  );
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

test("lifecycle events use exact credentials and one revoked Agent does not block another", async () => {
  const harness = createHarness({
    pluginConfig: {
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
    harness.hooks.get("before_agent_start")({}, { agentId: "main" });
    harness.hooks.get("before_agent_start")({}, { agentId: "second" });
    await harness.hooks.get("gateway_stop")({ reason: "first drain" });

    const firstEvents = requests.filter(
      ({ payload }) => payload.hook === "before_agent_run",
    );
    assert.deepEqual(
      firstEvents.map(({ payload, authorization }) => [
        payload.nativeAgentId,
        authorization,
      ]),
      [
        ["main", `Bearer ${tokenA}`],
        ["second", `Bearer ${tokenB}`],
      ],
    );

    requests.length = 0;
    mainRevoked = true;
    harness.hooks.get("before_agent_start")({}, { agentId: "main" });
    harness.hooks.get("before_agent_start")({}, { agentId: "second" });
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
    harness.hooks.get("before_agent_start")({}, { agentId: "main" });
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
    harness.hooks.get("before_agent_start")({}, { agentId: "second" });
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
    harness.hooks.get("before_agent_start")({}, { agentId: "second" });
    await harness.hooks.get("gateway_stop")({ reason: "drain" });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(bridgeConfig(harness).token, tokenA);
  assert.equal(
    requests.some(({ url }) => url.endsWith("/api/openclaw/events")),
    false,
  );
  assert.equal(
    harness.warnings.some((message) =>
      message.includes("will not be used as a fallback"),
    ),
    true,
  );
});

test("legacy global token remains isolated and exact scoped credentials take precedence", async () => {
  const globalToken = "legacy-internal-global-token";
  const harness = createHarness({
    pluginConfig: {
      token: globalToken,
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

test("beta.2 single credential migrates without reissue and survives restart", async () => {
  const first = createHarness({
    pluginConfig: {
      token: tokenB,
    },
  });
  const requests = [];
  const originalFetch = globalThis.fetch;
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

  try {
    await first.hooks.get("gateway_start")({ port: 18789 });
    assert.equal(bridgeConfig(first).token, undefined);
    assert.equal(bridgeConfig(first).credentials["openclaw:second"], tokenB);
    assert.equal(
      first.afterWrites.some(({ mode }) => mode === "none"),
      true,
    );
    assert.equal(
      first.info.join("\n").includes(tokenB) ||
        first.warnings.join("\n").includes(tokenB),
      false,
    );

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
    globalThis.fetch = originalFetch;
  }
});
