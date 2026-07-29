# Changelog

## 0.5.0-beta.4 (unreleased)

- Add `kindergarten status [--json]` with fully redacted per-Agent credential
  presence and Gateway activation state.
- Persist `restart_required` after pair/unpair and mark the configuration
  `active` only after the Gateway actually starts.
- Return an explicit restart command after credential changes.
- Classify HTTP and network failures without printing response bodies, headers,
  credentials, hashes, or internal stack details.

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
