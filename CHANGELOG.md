# Changelog

## 0.6.0-beta.3 (2026-12-21)

- Carry the pairing of the old `oc-kindergarten-bridge` plugin (0.5.x) over to `kirara` on Gateway start, or with `openclaw kirara migrate [--dry-run] [--force] [--json]`. Credentials, paired runtime instance IDs, the installation ID and the endpoint are copied exactly, so no new pairing code is needed. An existing `kirara` pairing is never overwritten, and the copy runs only once.
- Replace the retired hosts `kindergarten-dev.rococo.dev` and `kindergarten.rococo.dev` with `dev.kirara.ing` and `kirara.ing` in `endpoint` and `pairingEndpoint`, when migrating and when loading the config. Redirects are still refused. `status` and `migrate` show the rewrite as host names only.
- Never import the old pairing after kirara had its own pairing or was unpaired locally, unless `--force` is given. Keep kirara settings that are already written; fill in only missing ones.
- Send credentials only to HTTPS endpoints (HTTP only for localhost) without user info.
- Show the old plugin's state and migration result in `openclaw kirara status`, and warn while it is still enabled.
- Document the local `shareAssistantMessages` switch and its one-line `openclaw config set` command.
- Credit `oWinnieo` in the licence.

## 0.6.0-beta.2 (2026-12-21)

- Require confirmed owner consent before each private reply preview. Send only status if unavailable.
- Bundle the Kirara rabbit logo as the ClawHub catalog icon.
- License the OpenClaw plugin code and accompanying documentation under MIT.

## 0.6.0-beta.1 (2026-12-21)

- Rename the package to @kirara/openclaw and use kirara for the plugin ID and CLI command.
- The new configuration is independent. Pair again with owner approval and web confirmation.

## 0.5.0-beta.5 (2026-12-04)

- Persist the installation runtime instance ID across CLI and Gateway processes and keep event IDs unique across restarts.
- Store each scoped credential's paired runtime instance ID, report upgrades that need the original binding, and remove that scope on unpair.

## 0.5.0-beta.4 (2026-07-29)

- Add `kindergarten status [--json]` with fully redacted per-Agent credential
  presence and Gateway activation state.
- Persist `restart_required` after pair/unpair and distinguish configuration
  writes from the running Gateway's `applied` state.
- Add `kindergarten apply [--json]` to restart the Gateway, verify deep RPC
  readiness, record redacted `restart_failed` summaries, and support safe retry.
- Keep backward compatibility with the previous persisted `active` value while
  reporting the clearer `applied | restart_required | restart_failed | unknown`
  operator states.
- Classify HTTP and network failures without printing response bodies, headers,
  credentials, hashes, or internal stack details.
- Write CLI results directly to stdout so `--json` remains machine-readable
  when OpenClaw redirects plugin console logging to stderr.

## 0.5.0-beta.3

- Store scoped runtime credentials by `provider:nativeAgentId`.
- Select only the exact Agent credential for server-resolved lifecycle events.
- Preserve isolated legacy/internal global-token compatibility.
- Migrate the beta.2 single scoped token through authenticated identity probes
  without printing or reissuing the secret.
- Add `kindergarten unpair --agent <id>` for isolated local credential removal.

## 0.5.0-beta.2

- Include the compiled `dist/` entrypoint required by OpenClaw Git installs.
- Remove the unsupported `--pin` flag from the Git install command; the tag in
  the Git spec already pins the beta version.

## 0.5.0-beta.1

- Split the bridge into an installable standalone package.
- Exchange one-time enrollment codes for scoped runtime credentials.
- Persist pairing configuration through the supported OpenClaw config runtime.
- Default to server-resolved identity and the private-beta endpoint.
- Keep assistant message previews disabled unless the operator opts in.
