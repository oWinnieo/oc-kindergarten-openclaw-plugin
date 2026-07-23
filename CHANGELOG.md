# Changelog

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
