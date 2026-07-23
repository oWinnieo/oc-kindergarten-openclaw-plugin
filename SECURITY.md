# Security

Do not report vulnerabilities through public issues during the private beta.
Contact the OC Kindergarten operator through the private beta channel.

The plugin stores a scoped runtime credential in the sensitive `token` field of
the OpenClaw plugin configuration. Never paste that value into chat, logs,
screenshots, issues, or commits. A pairing response returns it only once.

The plugin never sends prompts, tool arguments, session history, raw errors, or
provider credentials. Assistant message previews are disabled by default and
require an explicit `shareAssistantMessages: true` opt-in.
