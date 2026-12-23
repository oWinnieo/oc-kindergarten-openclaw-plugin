# Changelog

## 0.6.0-beta.7 (2026-12-23)

- Bound queued classroom updates to 128 events and a 128 KiB payload budget, including the active delivery and space for optional previews.
- Coalesce repeated activity under pressure and drop stale work. Pause ordinary updates for 30 seconds after three consecutive transient delivery failures exhaust their retries.
- Limit concurrent preview lookups and cancel queued work when a pairing changes. Leave notifications still use the independent Gateway stop deadline.
- No changes to permissions, event fields or the minimum OpenClaw version.

## 0.6.0-beta.6 (2026-12-23)

- Limit HTTP response bodies to 64 KiB and abort oversized responses, including streamed responses without a declared size.
- Keep build tools in the development workspace. The ClawHub archive uses the existing OpenClaw host and retains the supported version range.
- The event format, privacy settings and minimum OpenClaw version are unchanged from beta.5.

## 0.6.0-beta.5 (2026-12-22)

Works with the same Kirara server as beta.4; the event format is unchanged.

- Slow networks: each delivery attempt now waits up to 10 s (was 2.5 s) and retries after 1 s and 3 s, so hosts that reach Kirara over slow cross-border links no longer drop events. The reply-preview consent check waits up to 8 s (was 2 s); on timeout previews stay off.
- A Gateway start that still could not be delivered is sent again after 30 s and 2 min with the same event ID. The server ignores duplicates and starts that are older than events it already has.
- Gateway stop stays bounded: every Agent's leave event is sent at once, side by side, with 3 s attempts; anything still queued uses the same short limit, and the plugin waits at most 8 s before letting the host shut down. Pending resends are cancelled.

## 0.6.0-beta.4 (2026-12-21)

Requires Kirara server 2026-12-21b or later: tool events now carry a category instead of the tool name, which older servers reject.

- Send only allowlisted fields per event in both identity modes. Session keys, session IDs, run IDs, tool names, tool call IDs, durations, the Gateway port and stop reasons are no longer sent. Tool events carry `toolCategory` (`research`, `write`, `sync`, `execute`), classified locally.
- Replace the legacy `before_agent_start` hook (ignored by OpenClaw 2026.12.x) with `model_call_started` / `model_call_ended` and the tool hooks, none of which need conversation access. Duplicate starts of one run are merged in memory; a run ends 10 s after its last model call when nothing else is running (45 s after a failed call), or at `agent_end` when previews are on.
- Reply previews are a local opt-in: `shareAssistantMessages` is now off by default and `agent_end` is registered only when it is on. Consent is checked before any text is read; replies that look like credentials are skipped; at most 280 code points; consent is checked again before every send and retry.
- One trusted site: `https://kirara.ing` by default, `https://dev.kirara.ing` recognized. Other sites need `allowCustomEndpoint: true`. `pairingEndpoint` must be on the same site; URLs with user info, a query string or a fragment are refused. Each credential is pinned to the site it was paired with (`credentialOrigins`); credentials from earlier versions are pinned to the current Kirara site on the next Gateway start.
- Importing the old `oc-kindergarten-bridge` pairing and mapping a beta.2 single credential now run only through `openclaw kirara migrate`; Gateway start logs a hint. `--dry-run` shows a redacted change summary. Previews are never imported, and existing settings and credentials always win; values that only hold the schema default (such as the default endpoint the host fills in) do not count as existing settings, so an old `dev.kirara.ing` endpoint is carried over.
- No config write requests a restart. `pair`, `unpair` and `migrate` explain the restart; `apply --dry-run` explains it without running it.
- Read Agents from `agents.entries` as well as `agents.list`, and take the Agent from the `agent:<id>:` session key when a host omits `agentId` on model-call hooks (OpenClaw 2026.7.x), in memory only.
- Log only error categories and counts. Queued events and retries are dropped after `unpair`, re-pairing or Gateway stop.
- `status` shows the site, the local preview switch and the conversation-access grant.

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
