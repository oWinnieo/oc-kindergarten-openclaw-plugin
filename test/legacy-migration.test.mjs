import assert from "node:assert/strict";
import test from "node:test";

import plugin from "../dist/index.js";

const tokenOld = `ockg_rt_${"O".repeat(43)}`;
const tokenOld2 = `ockg_rt_${"P".repeat(43)}`;
const tokenNew = `ockg_rt_${"N".repeat(43)}`;
const LEGACY = "oc-kindergarten-bridge";
const OLD_ENDPOINT = "https://kindergarten.example/api/openclaw/events";

function legacyEntry(enabled = false) {
  return {
    enabled,
    config: {
      endpoint: OLD_ENDPOINT,
      credentials: { "openclaw:main": tokenOld, "openclaw:second": tokenOld2 },
      credentialRuntimeInstanceIds: {
        "openclaw:main": "rt-paired-main",
        "openclaw:second": "rt-paired-second",
      },
      runtimeInstanceId: "rt-installation",
      identityMode: "server",
      shareAssistantMessages: false,
      gatewayActivation: { state: "applied" },
    },
  };
}

function createHarness({ ownConfig, legacy, agents = ["main", "second"] }) {
  const actions = new Map();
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
  const hooks = new Map();
  const warnings = [];
  const info = [];
  const afterWrites = [];
  const entries = { kirara: { enabled: true, config: structuredClone(ownConfig) } };
  if (legacy) entries[LEGACY] = structuredClone(legacy);
  const draft = {
    agents: { list: agents.map((id) => ({ id, name: `${id} Agent` })) },
    plugins: { entries },
  };
  plugin.register({
    pluginConfig: structuredClone(ownConfig),
    config: structuredClone(draft),
    logger: {
      info: (message) => info.push(message),
      warn: (message) => warnings.push(message),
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
        runCommandWithTimeout: async () => ({ code: 0, termination: "exit" }),
      },
    },
    registerCli(register) {
      register({
        program: {
          command(name) {
            assert.equal(name, "kirara");
            return { command, description() { return this; } };
          },
        },
        config: draft,
      });
    },
    on: (name, handler) => hooks.set(name, handler),
  });
  return { actions, afterWrites, draft, hooks, info, warnings };
}

async function capture(callback) {
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const requests = [];
  const output = [];
  globalThis.fetch = async (url, init) => {
    requests.push({
      url: String(url),
      payload: JSON.parse(init.body),
      authorization: init.headers.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), { status: 202 });
  };
  process.stdout.write = (value) => {
    output.push(String(value));
    return true;
  };
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
  return { requests, output: output.join("") };
}

const kirara = (harness) => harness.draft.plugins.entries.kirara.config;

test("Gateway start carries over the old plugin pairing exactly", async () => {
  const harness = createHarness({ ownConfig: { credentials: {} }, legacy: legacyEntry() });
  const { requests } = await capture(() =>
    harness.hooks.get("gateway_start")({ port: 18789 }),
  );
  const config = kirara(harness);
  assert.deepEqual(config.credentials, {
    "openclaw:main": tokenOld,
    "openclaw:second": tokenOld2,
  });
  assert.deepEqual(config.credentialRuntimeInstanceIds, {
    "openclaw:main": "rt-paired-main",
    "openclaw:second": "rt-paired-second",
  });
  assert.equal(config.runtimeInstanceId, "rt-installation");
  assert.equal(config.endpoint, OLD_ENDPOINT);
  assert.equal(config.shareAssistantMessages, false);
  assert.equal(config.legacyMigration.source, LEGACY);
  assert.equal(config.legacyMigration.agents, 2);
  assert.deepEqual(harness.draft.plugins.entries[LEGACY], legacyEntry());
  assert.equal(harness.afterWrites[0].mode, "none");
  const events = requests.filter(({ url }) => url === OLD_ENDPOINT);
  assert.deepEqual(
    events.map(({ payload, authorization }) => [
      payload.nativeAgentId,
      payload.runtimeInstanceId,
      authorization,
    ]).sort(),
    [
      ["main", "rt-paired-main", `Bearer ${tokenOld}`],
      ["second", "rt-paired-second", `Bearer ${tokenOld2}`],
    ],
  );
  const logs = [...harness.info, ...harness.warnings].join("\n");
  assert.equal(logs.includes("ockg_rt_"), false);
  assert.match(harness.info.join("\n"), /main, second/);
});

test("an existing kirara pairing is never overwritten", async () => {
  const ownConfig = {
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  const harness = createHarness({ ownConfig, legacy: legacyEntry() });
  const { output } = await capture(async () => {
    await harness.hooks.get("gateway_start")({ port: 18789 });
    await harness.actions.get("migrate")({ json: true });
  });
  assert.deepEqual(kirara(harness).credentials, ownConfig.credentials);
  assert.equal(kirara(harness).runtimeInstanceId, "rt-new");
  assert.equal(kirara(harness).legacyMigration.status, "skipped");
  const result = JSON.parse(output);
  assert.equal(result.legacyPlugin.migration, "skipped_new_paired");
  assert.equal(result.configuration, "unchanged");
  assert.equal(output.includes("ockg_rt_"), false);
});

test("migrate CLI reports agents only and needs apply afterwards", async () => {
  const harness = createHarness({ ownConfig: {}, legacy: legacyEntry(true) });
  const dry = await capture(() =>
    harness.actions.get("migrate")({ dryRun: true, json: true }),
  );
  const planned = JSON.parse(dry.output);
  assert.equal(planned.dryRun, true);
  assert.equal(planned.legacyPlugin.migration, "available");
  assert.deepEqual(planned.legacyPlugin.agents, ["main", "second"]);
  assert.equal(kirara(harness).credentials, undefined);

  const run = await capture(() => harness.actions.get("migrate")({}));
  assert.match(run.output, /Migration: migrated \(Agents: main, second\)/);
  assert.match(run.output, /openclaw kirara apply/);
  assert.match(run.output, /openclaw plugins disable oc-kindergarten-bridge/);
  assert.match(run.output, /do NOT run its unpair first/);
  assert.equal(run.output.includes("ockg_rt_"), false);
  assert.equal(harness.afterWrites.at(-1).mode, "restart");
  assert.equal(kirara(harness).gatewayActivation.state, "restart_required");
  assert.equal(kirara(harness).credentials["openclaw:main"], tokenOld);

  const status = await capture(() => harness.actions.get("status")({ json: true }));
  const snapshot = JSON.parse(status.output);
  assert.equal(snapshot.legacyPlugin.enabled, true);
  assert.equal(snapshot.legacyPlugin.migration, "migrated");
  assert.equal(status.output.includes("ockg_rt_"), false);
  await capture(() => harness.hooks.get("gateway_start")({ port: 18789 }));
  assert.equal(
    harness.warnings.some((line) => line.includes("still enabled")),
    true,
  );
  assert.equal(harness.warnings.join("\n").includes("ockg_rt_"), false);
});

test("the copy runs once, so a later unpair is not undone", async () => {
  const first = createHarness({ ownConfig: {}, legacy: legacyEntry() });
  await capture(async () => {
    await first.hooks.get("gateway_start")({ port: 18789 });
    await first.actions.get("unpair")({ agent: "main" });
    await first.actions.get("unpair")({ agent: "second" });
  });
  const afterUnpair = structuredClone(kirara(first));
  assert.deepEqual(afterUnpair.credentials, {});
  const restarted = createHarness({ ownConfig: afterUnpair, legacy: legacyEntry() });
  await capture(() => restarted.hooks.get("gateway_start")({ port: 18789 }));
  assert.deepEqual(kirara(restarted).credentials, {});
  const forced = await capture(() =>
    restarted.actions.get("migrate")({ force: true, json: true }),
  );
  assert.equal(JSON.parse(forced.output).legacyPlugin.migration, "migrated");
  assert.equal(kirara(restarted).credentials["openclaw:main"], tokenOld);
});

test("without an old pairing nothing is written for migration", async () => {
  const harness = createHarness({
    ownConfig: {},
    legacy: { enabled: false, config: { endpoint: OLD_ENDPOINT, credentials: {} } },
  });
  await capture(() => harness.hooks.get("gateway_start")({ port: 18789 }));
  assert.equal(kirara(harness).legacyMigration, undefined);
  assert.equal(kirara(harness).credentials, undefined);
});

test("retired hosts are rewritten exactly; other hosts are untouched", async () => {
  const legacy = legacyEntry();
  legacy.config.endpoint =
    "https://kindergarten-dev.rococo.dev/api/openclaw/events";
  legacy.config.pairingEndpoint =
    "https://kindergarten.rococo.dev/api/runtime/enrollments/pair";
  const harness = createHarness({ ownConfig: {}, legacy });
  const migrated = await capture(async () => {
    await harness.hooks.get("gateway_start")({ port: 18789 });
  });
  assert.equal(kirara(harness).endpoint, "https://dev.kirara.ing/api/openclaw/events");
  assert.equal(
    kirara(harness).pairingEndpoint,
    "https://kirara.ing/api/runtime/enrollments/pair",
  );
  assert.equal(
    harness.draft.plugins.entries[LEGACY].config.endpoint,
    "https://kindergarten-dev.rococo.dev/api/openclaw/events",
  );
  assert.equal(
    migrated.requests.every(({ url }) =>
      url === "https://dev.kirara.ing/api/openclaw/events"),
    true,
  );

  const stored = {
    endpoint: "https://kindergarten.rococo.dev/api/openclaw/events",
    pairingEndpoint: "https://pair.example/api/runtime/enrollments/pair",
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  const existing = createHarness({ ownConfig: stored, agents: ["main"] });
  const run = await capture(async () => {
    await existing.hooks.get("gateway_start")({ port: 18789 });
    await existing.actions.get("status")({ json: true });
  });
  assert.deepEqual(
    [...new Set(run.requests.map(({ url }) => url))],
    ["https://kirara.ing/api/openclaw/events"],
  );
  assert.deepEqual(JSON.parse(run.output).endpointRewrites, [
    { field: "endpoint", from: "kindergarten.rococo.dev", to: "kirara.ing" },
  ]);

  const untouched = createHarness({
    ownConfig: {
      ...stored,
      endpoint: "https://kindergarten.rococo.dev.example/api/openclaw/events",
    },
    agents: ["main"],
  });
  const other = await capture(() =>
    untouched.hooks.get("gateway_start")({ port: 18789 }));
  assert.deepEqual(
    [...new Set(other.requests.map(({ url }) => url))],
    ["https://kindergarten.rococo.dev.example/api/openclaw/events"],
  );
});

test("a local unpair after a fresh kirara pairing never re-imports the old one", async () => {
  const ownConfig = {
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  const first = createHarness({ ownConfig, legacy: legacyEntry(), agents: ["main"] });
  await capture(async () => {
    await first.hooks.get("gateway_start")({ port: 18789 });
  });
  assert.equal(kirara(first).legacyMigration.status, "skipped");
  await capture(() => first.actions.get("unpair")({ agent: "main" }));
  const afterUnpair = structuredClone(kirara(first));
  assert.deepEqual(afterUnpair.credentials, {});

  const restarted = createHarness({
    ownConfig: afterUnpair,
    legacy: legacyEntry(),
    agents: ["main"],
  });
  const run = await capture(async () => {
    await restarted.hooks.get("gateway_start")({ port: 18789 });
    await restarted.actions.get("status")({ json: true });
  });
  assert.deepEqual(kirara(restarted).credentials, {});
  assert.equal(run.requests.length, 0);
  assert.equal(JSON.parse(run.output).legacyPlugin.migration, "skipped");
  const forced = await capture(() =>
    restarted.actions.get("migrate")({ force: true, json: true }));
  assert.equal(JSON.parse(forced.output).legacyPlugin.migration, "migrated");
  assert.equal(kirara(restarted).credentials["openclaw:main"], tokenOld);
  assert.equal(kirara(restarted).legacyMigration.status, "migrated");
});

test("unpair records the old pairing as set aside", async () => {
  const harness = createHarness({
    ownConfig: {
      credentials: { "openclaw:main": tokenNew },
      credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    },
    legacy: { enabled: false, config: { credentials: {} } },
    agents: ["main"],
  });
  await capture(() => harness.actions.get("unpair")({ agent: "main" }));
  assert.equal(kirara(harness).legacyMigration.status, "unpaired");
});

test("migration keeps settings already written under kirara", async () => {
  const legacy = legacyEntry();
  legacy.config.shareAssistantMessages = true;
  legacy.config.agentMap = { main: "old-classroom" };
  legacy.config.defaultAgentId = "old-default";
  const ownConfig = {
    endpoint: "https://custom.example/api/openclaw/events",
    shareAssistantMessages: false,
    agentMap: { main: "kept-classroom" },
  };
  const harness = createHarness({ ownConfig, legacy });
  const run = await capture(() =>
    harness.hooks.get("gateway_start")({ port: 18789 }));
  const config = kirara(harness);
  assert.equal(config.endpoint, ownConfig.endpoint);
  assert.equal(config.shareAssistantMessages, false);
  assert.deepEqual(config.agentMap, ownConfig.agentMap);
  assert.equal(config.defaultAgentId, "old-default");
  assert.equal(config.runtimeInstanceId, "rt-installation");
  assert.equal(config.credentials["openclaw:main"], tokenOld);
  assert.deepEqual(
    [...new Set(run.requests.map(({ url }) => url))],
    [ownConfig.endpoint],
  );
});

test("credentials are sent only to HTTPS or local HTTP endpoints without user info", async () => {
  const paired = {
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  for (const endpoint of [
    "http://kirara.example/api/openclaw/events",
    "https://kindergarten.rococo.dev:1@evil.example/api/openclaw/events",
    "https://user@kirara.ing/api/openclaw/events",
  ]) {
    const harness = createHarness({ ownConfig: { ...paired, endpoint }, agents: ["main"] });
    const run = await capture(async () => {
      await harness.hooks.get("gateway_start")({ port: 18789 });
      await harness.actions.get("status")({ json: true });
    });
    assert.equal(run.requests.length, 0, endpoint);
    assert.deepEqual(JSON.parse(run.output).endpointRewrites, [], endpoint);
    assert.equal(
      harness.warnings.some((line) => line.includes("must be HTTPS")),
      true,
    );
    await assert.rejects(
      capture(() => harness.actions.get("pair")("PAIR-CODE", { agent: "main" })),
      /must be HTTPS/,
    );
  }
  const local = createHarness({
    ownConfig: { ...paired, endpoint: "http://127.0.0.1:8787/api/openclaw/events" },
    agents: ["main"],
  });
  const run = await capture(() => local.hooks.get("gateway_start")({ port: 18789 }));
  assert.deepEqual(
    [...new Set(run.requests.map(({ url }) => url))],
    ["http://127.0.0.1:8787/api/openclaw/events"],
  );
});
