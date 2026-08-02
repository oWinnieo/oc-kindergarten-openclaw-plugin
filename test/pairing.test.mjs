import assert from "node:assert/strict";
import test from "node:test";

import plugin from "../dist/index.js";

function commandHarness() {
  const actions = new Map();
  const rootCommand = {
    command(name) {
      assert.equal(["status", "apply", "pair", "unpair"].includes(name), true);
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
        assert.equal(name, "kindergarten");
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
        "oc-kindergarten-bridge": {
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
  process.stdout.write = (value) => {
    output.push(String(value));
    return true;
  };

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
    "https://kindergarten-dev.rococo.dev/api/runtime/enrollments/pair",
  );
  assert.equal(requested.init.headers.authorization, undefined);
  assert.equal(
    draft.plugins.entries["oc-kindergarten-bridge"].config.credentials[
      "openclaw:main"
    ],
    issuedToken,
  );
  assert.equal(
    draft.plugins.entries["oc-kindergarten-bridge"].config.token,
    undefined,
  );
  assert.equal(
    draft.plugins.entries["oc-kindergarten-bridge"].config.identityMode,
    "server",
  );
  assert.deepEqual(requestedRestart, {
    mode: "restart",
    reason: "OC Kindergarten runtime credential updated",
  });
  assert.equal(
    draft.plugins.entries["oc-kindergarten-bridge"].config.gatewayActivation
      .state,
    "restart_required",
  );
  assert.equal(output.join("\n").includes(issuedToken), false);
  assert.equal(output.join("\n").includes('"credentialStored": true'), true);
  assert.equal(
    output.join("\n").includes(
      '"applyCommand": "openclaw kindergarten apply"',
    ),
    true,
  );
  assert.equal(hooks.has("agent_end"), true);
});
