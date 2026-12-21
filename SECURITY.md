# Security

Report vulnerabilities privately to the Kirara operator. Do not disclose
vulnerability details or credentials in public issues.

The plugin stores a scoped runtime credential in the sensitive `token` field of
the OpenClaw plugin configuration. Never paste that value into chat, logs,
screenshots, issues, or commits. A pairing response returns it only once.

The plugin never sends prompts, tool arguments, session history, raw errors, or
provider credentials. Assistant message previews are disabled by default and
require fresh owner consent in Kirara on each send. An explicit `shareAssistantMessages: false` also blocks previews locally.
