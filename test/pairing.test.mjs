import assert from "node:assert/strict";
import test from "node:test";

import { readFileSync } from "node:fs";
import plugin from "../dist/index.js";

test("Kirara package and built plugin match the manifest", () => {
  const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const pkg = read("../package.json");
  const manifest = read("../openclaw.plugin.json");
  assert.equal(pkg.name, "@kirara/openclaw");
  assert.equal(manifest.id, "kirara");
  assert.equal(plugin.id, manifest.id);
  assert.equal(plugin.name, manifest.name);
  assert.equal(plugin.description, manifest.description);
});

function commandHarness() {
  const actions = new Map();
  const rootCommand = {
    command(name) {
      assert.equal(["status", "migrate", "apply", "pair", "unpair"].includes(name), true);
      return {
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
    },
    description() {
      return this;
    },
  };
  return {
    program: {
      command(name) {
        assert.equal(name, "kirara");
        return rootCommand;
      },
    },
    action: (name = "pair") => actions.get(name),
  };
}

test("pair exchanges the one-time code and persists the scoped credential", async () => {
  const commands = commandHarness();
  const hooks = new Map();
  const draft = {
    plugins: {
      entries: {
        "kirara": {
          enabled: true,
          config: {},
        },
      },
    },
  };
  let requested;
  let requestedRestart;
  const issuedToken = `ockg_rt_${"A".repeat(43)}`;
  const originalFetch = globalThis.fetch;
  const originalWrite = process.stdout.write;
  const output = [];
  globalThis.fetch = async (url, init) => {
    requested = { url: String(url), init };
    return new Response(
      JSON.stringify({
        ok: true,
        pairing: {
          enrollmentId: "enrollment-1",
          status: "pending_parent_confirmation",
          provider: "openclaw",
          nativeAgentId: "main",
          credential: {
            token: issuedToken,
            tokenType: "Bearer",
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  process.stdout.write = (value, ...rest) =>
    // CLI output is a string; the test runner reports through stdout as bytes.
    typeof value === "string"
      ? (output.push(value), true)
      : originalWrite.call(process.stdout, value, ...rest);

  try {
    plugin.register({
      pluginConfig: {},
      config: {
        agents: {
          list: [{ id: "main", name: "Main Agent" }],
        },
      },
      logger: {
        info() {},
        warn() {},
      },
      runtime: {
        config: {
          async mutateConfigFile({ afterWrite, mutate }) {
            requestedRestart = afterWrite;
            const result = await mutate(draft);
            return { nextConfig: draft, result };
          },
        },
        system: {
          async runCommandWithTimeout() {
            return {
              stdout: "",
              stderr: "",
              code: 0,
              signal: null,
              killed: false,
              termination: "exit",
            };
          },
        },
      },
      registerCli(register) {
        register({
          program: commands.program,
          config: {
            agents: {
              list: [{ id: "main", name: "Main Agent" }],
            },
          },
        });
      },
      on(name, handler) {
        hooks.set(name, handler);
      },
    });

    const pair = commands.action();
    assert.equal(typeof pair, "function");
    await pair("AAAAA-BBBBB-CCCCC-DDDDD", { agent: "main" });
  } finally {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalWrite;
  }

  assert.equal(
    requested.url,
    "https://kirara.ing/api/runtime/enrollments/pair",
  );
  assert.equal(requested.init.headers.authorization, undefined);
  assert.equal(
    draft.plugins.entries["kirara"].config.credentials[
      "openclaw:main"
    ],
    issuedToken,
  );
  assert.equal(
    draft.plugins.entries["kirara"].config.token,
    undefined,
  );
  assert.equal(
    draft.plugins.entries["kirara"].config.identityMode,
    "server",
  );
  assert.deepEqual(requestedRestart, {
    mode: "none",
    reason: "Kirara runtime credential updated",
  });
  assert.equal(
    draft.plugins.entries["kirara"].config.gatewayActivation
      .state,
    "restart_required",
  );
  assert.equal(output.join("\n").includes(issuedToken), false);
  assert.equal(output.join("\n").includes('"credentialStored": true'), true);
  assert.equal(
    output.join("\n").includes(
      '"applyCommand": "openclaw kirara apply"',
    ),
    true,
  );
  // Reply text is a local opt-in: no conversation hook by default.
  assert.equal(hooks.has("agent_end"), false);
  assert.equal(hooks.has("before_agent_start"), false);
  assert.equal(hooks.has("model_call_started"), true);
  assert.equal(
    draft.plugins.entries["kirara"].config.credentialOrigins["openclaw:main"],
    "https://kirara.ing",
  );
});
