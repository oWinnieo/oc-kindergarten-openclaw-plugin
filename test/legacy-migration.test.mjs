import assert from "node:assert/strict";
import test from "node:test";

import plugin from "../dist/index.js";

const tokenOld = `ockg_rt_${"O".repeat(43)}`;
const tokenOld2 = `ockg_rt_${"P".repeat(43)}`;
const tokenNew = `ockg_rt_${"N".repeat(43)}`;
const LEGACY = "oc-kindergarten-bridge";
const OLD_ENDPOINT = "https://dev.kirara.ing/api/openclaw/events";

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
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);
  try {
    await callback();
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }
  return { requests, output: output.join("") };
}

const kirara = (harness) => harness.draft.plugins.entries.kirara.config;


test("Gateway start no longer imports the old pairing; it only points to migrate", async () => {
  const harness = createHarness({ ownConfig: { credentials: {} }, legacy: legacyEntry() });
  const { requests } = await capture(() =>
    harness.hooks.get("gateway_start")({ port: 18789 }),
  );
  assert.deepEqual(kirara(harness).credentials, {});
  assert.equal(kirara(harness).legacyMigration, undefined);
  assert.equal(requests.length, 0);
  assert.match(harness.info.join("\n"), /openclaw kirara migrate --dry-run/);
  assert.equal(harness.afterWrites.every(({ mode }) => mode === "none"), true);
});

test("migrate carries over the old plugin pairing exactly and pins its site", async () => {
  const harness = createHarness({ ownConfig: { credentials: {} }, legacy: legacyEntry() });
  await capture(() => harness.actions.get("migrate")({ json: true }));
  const config = kirara(harness);
  assert.deepEqual(config.credentials, {
    "openclaw:main": tokenOld,
    "openclaw:second": tokenOld2,
  });
  assert.deepEqual(config.credentialRuntimeInstanceIds, {
    "openclaw:main": "rt-paired-main",
    "openclaw:second": "rt-paired-second",
  });
  assert.deepEqual(config.credentialOrigins, {
    "openclaw:main": "https://dev.kirara.ing",
    "openclaw:second": "https://dev.kirara.ing",
  });
  assert.equal(config.runtimeInstanceId, "rt-installation");
  assert.equal(config.endpoint, OLD_ENDPOINT);
  assert.equal(config.shareAssistantMessages, undefined);
  assert.equal(config.legacyMigration.source, LEGACY);
  assert.equal(config.legacyMigration.agents, 2);
  assert.deepEqual(harness.draft.plugins.entries[LEGACY], legacyEntry());
  assert.equal(harness.afterWrites.every(({ mode }) => mode === "none"), true);

  const gateway = createHarness({ ownConfig: structuredClone(config), legacy: legacyEntry() });
  const { requests } = await capture(() =>
    gateway.hooks.get("gateway_start")({ port: 18789 }),
  );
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
  const logs = [...gateway.info, ...gateway.warnings].join("\n");
  assert.equal(logs.includes("ockg_rt_"), false);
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
  const result = JSON.parse(output.slice(output.indexOf("{")));
  assert.equal(result.legacyPlugin.migration, "skipped_new_paired");
  assert.equal(result.configuration, "unchanged");
  assert.equal(output.includes("ockg_rt_"), false);
});

test("migrate --dry-run shows a redacted summary; migrate needs apply afterwards", async () => {
  const harness = createHarness({ ownConfig: {}, legacy: legacyEntry(true) });
  const before = structuredClone(harness.draft);
  const dry = await capture(() =>
    harness.actions.get("migrate")({ dryRun: true, json: true }),
  );
  const planned = JSON.parse(dry.output);
  assert.equal(planned.dryRun, true);
  assert.equal(planned.legacyPlugin.migration, "available");
  assert.deepEqual(planned.legacyPlugin.agents, ["main", "second"]);
  assert.equal(planned.legacyPlugin.changes.credentialsAdded, 2);
  assert.deepEqual(planned.legacyPlugin.changes.settingsAdded, [
    "endpoint",
    "runtimeInstanceId",
    "identityMode",
  ]);
  assert.equal(dry.output.includes("ockg_rt_"), false);
  assert.equal(dry.output.includes("rt-paired"), false);
  assert.deepEqual(harness.draft, before);
  assert.equal(harness.afterWrites.length, 0);
  assert.equal(dry.requests.length, 0);

  const run = await capture(() => harness.actions.get("migrate")({}));
  assert.match(run.output, /Migration: migrated \(Agents: main, second\)/);
  assert.match(run.output, /openclaw kirara apply/);
  assert.match(run.output, /Why restart:/);
  assert.match(run.output, /openclaw plugins disable oc-kindergarten-bridge/);
  assert.match(run.output, /do NOT run its unpair first/);
  assert.equal(run.output.includes("ockg_rt_"), false);
  assert.equal(harness.afterWrites.at(-1).mode, "none");
  assert.equal(kirara(harness).gatewayActivation.state, "restart_required");
  assert.equal(kirara(harness).credentials["openclaw:main"], tokenOld);

  const writesAfterFirst = harness.afterWrites.length;
  const again = await capture(() => harness.actions.get("migrate")({ json: true }));
  assert.equal(JSON.parse(again.output).configuration, "unchanged");
  assert.equal(JSON.parse(again.output).legacyPlugin.migration, "migrated");
  assert.equal(harness.afterWrites.length, writesAfterFirst + 1);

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

test("the import runs once, so a later unpair is not undone", async () => {
  const first = createHarness({ ownConfig: {}, legacy: legacyEntry() });
  await capture(async () => {
    await first.actions.get("migrate")({});
    await first.actions.get("unpair")({ agent: "main" });
    await first.actions.get("unpair")({ agent: "second" });
  });
  const afterUnpair = structuredClone(kirara(first));
  assert.deepEqual(afterUnpair.credentials, {});
  assert.deepEqual(afterUnpair.credentialOrigins, {});
  const restarted = createHarness({ ownConfig: afterUnpair, legacy: legacyEntry() });
  await capture(async () => {
    await restarted.hooks.get("gateway_start")({ port: 18789 });
    await restarted.actions.get("migrate")({});
  });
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
  await capture(async () => {
    await harness.hooks.get("gateway_start")({ port: 18789 });
    await harness.actions.get("migrate")({});
  });
  assert.equal(kirara(harness).legacyMigration, undefined);
  assert.equal(kirara(harness).credentials, undefined);
});

test("retired hosts are rewritten exactly; other hosts are untouched", async () => {
  const legacy = legacyEntry();
  legacy.config.endpoint =
    "https://kindergarten-dev.rococo.dev/api/openclaw/events";
  legacy.config.pairingEndpoint =
    "https://kindergarten-dev.rococo.dev/api/runtime/enrollments/pair";
  const harness = createHarness({ ownConfig: {}, legacy });
  await capture(() => harness.actions.get("migrate")({}));
  assert.equal(kirara(harness).endpoint, "https://dev.kirara.ing/api/openclaw/events");
  assert.equal(
    kirara(harness).pairingEndpoint,
    "https://dev.kirara.ing/api/runtime/enrollments/pair",
  );
  assert.equal(
    harness.draft.plugins.entries[LEGACY].config.endpoint,
    "https://kindergarten-dev.rococo.dev/api/openclaw/events",
  );
  const gateway = createHarness({ ownConfig: structuredClone(kirara(harness)) });
  const migrated = await capture(() => gateway.hooks.get("gateway_start")({ port: 18789 }));
  assert.ok(migrated.requests.length > 0);
  assert.equal(
    migrated.requests.every(({ url }) =>
      url === "https://dev.kirara.ing/api/openclaw/events"),
    true,
  );

  const stored = {
    endpoint: "https://kindergarten.rococo.dev/api/openclaw/events",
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
  // The upgraded credential is pinned to the site it is used with.
  assert.deepEqual(kirara(existing).credentialOrigins, {
    "openclaw:main": "https://kirara.ing",
  });
  assert.equal(kirara(existing).endpoint, stored.endpoint);

  // A look-alike host is a custom site: with the explicit switch it is used,
  // but a credential without a recorded site is never sent there.
  const untouched = createHarness({
    ownConfig: {
      ...stored,
      allowCustomEndpoint: true,
      endpoint: "https://kindergarten.rococo.dev.example/api/openclaw/events",
    },
    agents: ["main"],
  });
  const other = await capture(async () => {
    await untouched.hooks.get("gateway_start")({ port: 18789 });
    await untouched.actions.get("status")({ json: true });
  });
  assert.equal(other.requests.length, 0);
  const otherStatus = JSON.parse(other.output);
  assert.deepEqual(otherStatus.endpointRewrites, []);
  assert.equal(otherStatus.site.kind, "custom");
  assert.equal(otherStatus.credentials[0].site, "mismatch");
  assert.equal(kirara(untouched).credentialOrigins, undefined);
});

test("a local unpair after a fresh kirara pairing never re-imports the old one", async () => {
  const ownConfig = {
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  const first = createHarness({ ownConfig, legacy: legacyEntry(), agents: ["main"] });
  await capture(() => first.actions.get("migrate")({}));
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
  assert.equal(harness.afterWrites.at(-1).mode, "none");
});

test("migration keeps settings already written under kirara and never turns previews on", async () => {
  const legacy = legacyEntry();
  legacy.config.shareAssistantMessages = true;
  legacy.config.agentMap = { main: "old-classroom" };
  legacy.config.defaultAgentId = "old-default";
  legacy.config.endpoint = "https://kirara.ing/api/openclaw/events";
  const ownConfig = {
    endpoint: "https://dev.kirara.ing/api/openclaw/events",
    agentMap: { main: "kept-classroom" },
    unrelated: { keep: true },
  };
  const harness = createHarness({ ownConfig, legacy });
  const dry = await capture(() => harness.actions.get("migrate")({ dryRun: true, json: true }));
  assert.deepEqual(JSON.parse(dry.output).legacyPlugin.changes.settingsKept, ["endpoint"]);
  await capture(() => harness.actions.get("migrate")({}));
  const config = kirara(harness);
  assert.equal(config.endpoint, ownConfig.endpoint);
  assert.equal(config.shareAssistantMessages, undefined);
  assert.deepEqual(config.agentMap, ownConfig.agentMap);
  assert.deepEqual(config.unrelated, { keep: true });
  assert.equal(config.defaultAgentId, "old-default");
  assert.equal(config.runtimeInstanceId, "rt-installation");
  assert.equal(config.credentials["openclaw:main"], tokenOld);
  assert.equal(config.credentialOrigins["openclaw:main"], "https://dev.kirara.ing");
  const gateway = createHarness({ ownConfig: structuredClone(config) });
  const run = await capture(() => gateway.hooks.get("gateway_start")({ port: 18789 }));
  assert.deepEqual(
    [...new Set(run.requests.map(({ url }) => url))],
    [ownConfig.endpoint],
  );
});

test("credentials are sent only to the trusted site over HTTPS without user info", async () => {
  const paired = {
    credentials: { "openclaw:main": tokenNew },
    credentialRuntimeInstanceIds: { "openclaw:main": "rt-new" },
    runtimeInstanceId: "rt-new",
  };
  for (const [endpoint, extra] of [
    ["http://kirara.example/api/openclaw/events", {}],
    ["http://kirara.example/api/openclaw/events", { allowCustomEndpoint: true }],
    ["https://kirara.example/api/openclaw/events", {}],
    ["https://kindergarten.rococo.dev:1@evil.example/api/openclaw/events", {}],
    ["https://user@kirara.ing/api/openclaw/events", {}],
    ["https://kirara.ing/api/openclaw/events?token=x", {}],
    ["http://127.0.0.1:8787/api/openclaw/events", {}],
    ["https://kirara.ing/api/openclaw/events", { pairingEndpoint: "https://dev.kirara.ing/api/runtime/enrollments/pair" }],
  ]) {
    const harness = createHarness({ ownConfig: { ...paired, ...extra, endpoint }, agents: ["main"] });
    const run = await capture(async () => {
      await harness.hooks.get("gateway_start")({ port: 18789 });
      await harness.actions.get("status")({ json: true });
    });
    assert.equal(run.requests.length, 0, endpoint);
    const snapshot = JSON.parse(run.output);
    assert.deepEqual(snapshot.endpointRewrites, [], endpoint);
    assert.equal(snapshot.site.valid, false, endpoint);
    assert.equal(
      harness.warnings.some((line) => line.includes("Kirara skipped delivery")),
      true,
    );
    assert.equal(run.output.includes("token=x"), false);
    await assert.rejects(
      capture(() => harness.actions.get("pair")("PAIR-CODE", { agent: "main" })),
      /endpoint rejected/,
    );
  }
  const local = createHarness({
    ownConfig: {
      ...paired,
      allowCustomEndpoint: true,
      credentialOrigins: { "openclaw:main": "http://127.0.0.1:8787" },
      endpoint: "http://127.0.0.1:8787/api/openclaw/events",
    },
    agents: ["main"],
  });
  const run = await capture(() => local.hooks.get("gateway_start")({ port: 18789 }));
  assert.deepEqual(
    [...new Set(run.requests.map(({ url }) => url))],
    ["http://127.0.0.1:8787/api/openclaw/events"],
  );
  // A credential pinned to one Kirara site is never sent to the other one.
  const moved = createHarness({
    ownConfig: {
      ...paired,
      credentialOrigins: { "openclaw:main": "https://kirara.ing" },
      endpoint: "https://dev.kirara.ing/api/openclaw/events",
    },
    agents: ["main"],
  });
  const movedRun = await capture(() => moved.hooks.get("gateway_start")({ port: 18789 }));
  assert.equal(movedRun.requests.length, 0);
  assert.equal(
    moved.warnings.some((line) => line.includes("paired with a different site")),
    true,
  );
});

test("schema defaults filled in by the host do not block the old endpoint", async () => {
  const legacy = legacyEntry(false);
  legacy.config.endpoint = "https://dev.kirara.ing/api/openclaw/events";
  const harness = createHarness({
    ownConfig: {
      endpoint: "https://kirara.ing/api/openclaw/events",
      identityMode: "server",
      defaultAgentId: "agent-scout",
      unmappedAgentPolicy: "skip",
      shareAssistantMessages: false,
    },
    legacy,
  });
  const dry = await capture(() => harness.actions.get("migrate")({ dryRun: true, json: true }));
  const planned = JSON.parse(dry.output);
  assert.ok(planned.legacyPlugin.changes.settingsAdded.includes("endpoint"));
  assert.equal(planned.legacyPlugin.changes.settingsKept.includes("endpoint"), false);
  const run = await capture(() => harness.actions.get("migrate")({}));
  assert.match(run.output, /Added: 2 credential\(s\)/);
  assert.equal(kirara(harness).endpoint, "https://dev.kirara.ing/api/openclaw/events");
});
