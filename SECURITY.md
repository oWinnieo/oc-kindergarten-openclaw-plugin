# Security

Report vulnerabilities privately to the Kirara operator. Do not disclose
vulnerability details or credentials in public issues.

## Credentials and local storage

Each paired Agent has its own scoped runtime credential, stored in the
sensitive map `plugins.entries.kirara.config.credentials["openclaw:<agent>"]`.
Next to it the plugin keeps the paired runtime instance ID
(`credentialRuntimeInstanceIds`) and the site the credential was paired with
(`credentialOrigins`). A credential is sent only to that site and only for
its own Agent; it is never used as a fallback for another Agent. The legacy
`token` field is kept only for old internal producers and for the beta.2
migration below. Never paste any of these values into chat, logs,
screenshots, issues, or commits. A pairing response returns a credential
only once, and no command prints it.

## Configuration writes

The plugin writes only `plugins.entries.kirara` and never touches other
plugins, Agents, or the old `oc-kindergarten-bridge` entry. No write asks the
Gateway to reload or restart (`afterWrite: none`); only `apply` restarts.

| Trigger | Reads | Writes |
| --- | --- | --- |
| `status` | kirara entry, Agent list, old plugin entry | nothing |
| first use (pair, or an event in static mode) | kirara config | `runtimeInstanceId` if missing |
| `pair` | kirara config, Agent list | `enabled`, that Agent's `credentials`, `credentialRuntimeInstanceIds`, `credentialOrigins`, `identityMode: server`, `gatewayActivation` |
| `unpair` | kirara config | removes that Agent's three entries; `gatewayActivation`; `legacyMigration: unpaired` if an old plugin entry exists and nothing was recorded |
| `migrate --dry-run` | kirara config, old plugin entry | nothing |
| `migrate` | kirara config, old plugin entry | missing settings only (`endpoint`, `pairingEndpoint`, `token`, `runtimeInstanceId`, `identityMode`, `defaultAgentId`, `unmappedAgentPolicy`, `agentMap`); imported Agents' credentials, instance IDs and sites (existing entries win); `legacyMigration`; `gatewayActivation`; `enabled`. For a beta.2 single credential: that Agent's entries, and the old `token` is removed |
| `apply` | none | `gatewayActivation` (`applied` or `restart_failed` with a fixed reason code) |
| Gateway start | kirara config, old plugin entry (for a hint only) | `gatewayActivation: applied` when it was not; the current Kirara site for credentials paired before beta.4; `enabled` |

`apply` runs only the fixed commands `openclaw gateway restart` (once, 45 s
limit) and `openclaw gateway status --deep --require-rpc --json` (at most three
times, 12 s each). It never builds a command from user input or server data and
never loops. Reply previews are never turned on and the trusted site is never
changed by an upgrade or migration.

## Legacy migration

Importing a pairing of the old `oc-kindergarten-bridge` plugin, or mapping a
beta.2 single credential to its Agent, runs only through
`openclaw kirara migrate`. Gateway start only logs a one-line hint.
`--dry-run` prints a redacted summary (counts and setting names, never
values). Existing kirara pairings and settings are never overwritten, the old
plugin's entry is left as it is, and a repeated run changes nothing. The beta.2
mapping asks `POST /api/runtime/agents/discover` once per configured Agent
until one matches.

## Network

By default the plugin talks only to `https://kirara.ing`; the development site
`https://dev.kirara.ing` is also recognized. Pairing, discovery, events and
reply-consent checks all use the one configured site, compared by scheme, host
and port. A different site requires `allowCustomEndpoint: true`, set by the
local operator, and then HTTPS or HTTP on localhost only. URLs with user info,
a query string or a fragment, a `pairingEndpoint` on another site, and
redirects are refused.

All four requests below limit responses to 64 KiB. The plugin rejects an
oversized Content-Length before reading and counts bytes after decompression
as it reads. It cancels oversized responses and discards HTTP error bodies
without parsing them. If the consent check fails, reply previews stay off.

| Request | When | Body |
| --- | --- | --- |
| `POST /api/runtime/enrollments/pair` | `pair` | one-time code, provider, Agent ID, runtime instance ID, plugin version, profile draft |
| `POST /api/runtime/agents/discover` | `migrate`, beta.2 credential only | provider, Agent ID, runtime instance ID, plugin version |
| `POST /api/openclaw/events` | hooks below, paired Agents only | envelope plus the fields below |
| `POST /api/runtime/reply-consent` | before reading and before sending a preview | provider, Agent ID, runtime instance ID, time; no message text |

Event envelope (server mode): bridge version, kind, a random per-process event
ID (reused for retries), provider, Agent ID, runtime instance ID, adapter
version, hook, time. Static mode sends the classroom Agent ID (and the
OpenClaw Agent ID when known) instead of provider and runtime fields, and
never sends previews.

| Event | Data |
| --- | --- |
| `gateway_start`, `gateway_stop`, `before_agent_run`, `message_sending` | none |
| `before_tool_call` | `toolCategory`: `research`, `write`, `sync` or `execute` |
| `after_tool_call` | `toolCategory`; `error: "tool_failed"` on failure |
| `agent_end` | `success`; `error: "agent_failed"` on failure; `messageContent` only with consent |
| `message_sent` | `success`; `error: "message_failed"` on failure |

Never sent: session keys, session IDs, run IDs, channel, group or chat
identifiers, tool names, tool call IDs, tool parameters or results, durations,
Gateway port, stop reasons, prompts, system instructions, user messages, and
raw error text. Session keys and run IDs are used in memory only, to find the
Agent and to merge duplicate run starts. That state is bounded (512 sessions,
256 runs), and a run entry is dropped when the run ends or after 30 minutes.

Requests time out after 10 s (consent: 8 s; 3 s while the Gateway stops) and are
retried at most twice, after 1 s and 3 s. An undelivered Gateway start is sent
again after 30 s and 2 min with the same event ID. On Gateway stop the leave events
are sent side by side and the plugin waits at most 8 s.

The serial event queue includes the in-flight delivery. It accepts at most
128 events with a combined 128 KiB UTF-8 JSON budget. Reservations include the
runtime ID and the maximum escaped preview size. JavaScript object overhead is
separate. Under pressure the plugin coalesces consecutive matching activity
and evicts older tool and message events first. It checks the 60-second age
limit before delivery and retries. After three consecutive transient failures
exhaust retries, ordinary activity is discarded for 30 seconds. Gateway presence
uses its own retry policy. Leave events bypass the queue. Up to four initial
preview consent checks may run concurrently. When busy, the plugin can omit
a preview or drop an update to keep pending work bounded.

Logs contain error categories, counts and queue statistics, never request or response
bodies, raw errors or local configuration. After a local `unpair`, a re-pair or
Gateway stop, queued events and pending retries for the old credential are not
sent. Revoking an Agent on the website is separate from a local `unpair`.

## Conversation access and reply previews

New installs do not request conversation access. With
`shareAssistantMessages` off (the default) the plugin does not register
`agent_end`, the only hook it uses that carries the conversation, and a run's
end is inferred from model-call and tool hooks. The host still passes tool
parameters to the tool hooks and outgoing text to `message_sending`; the
plugin reads only the tool name (to pick a category locally) and the
success or error flags.

A preview needs both sides:

- locally, `shareAssistantMessages: true` and the host grant
  `plugins.entries.kirara.hooks.allowConversationAccess: true`;
- on the website, the owner's preview switch (an owner-level setting).

For each successful run the plugin first asks reply-consent. Only an explicit
`enabled: true` lets it read the final assistant reply of that run. Replies that
look like credentials, keys, tokens or passwords are skipped entirely;
otherwise at most 280 Unicode code points are sent. Consent is checked again
before every send and retry. Any failure, timeout, redirect, non-2xx answer,
invalid JSON or identity mismatch means no preview, while the status event is
still sent.

Retention in the plugin: no message text is written to disk or config. The
message list is referenced only while the consent check runs; only the
screened preview string waits in the delivery queue, until it is sent or
dropped. Retention on the Kirara side is described by Kirara.
