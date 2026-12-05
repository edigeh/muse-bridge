# Contributing

Thanks for helping improve muse-bridge.

## Setup

You need Node.js 22 or newer and `ffmpeg` on your `PATH` (the VM-skill tests run it).

```sh
git clone https://github.com/edigeh/muse-bridge.git
cd muse-bridge
npm test
```

The package has no runtime dependencies, so there is nothing to install. The unit tests use mocks and need no Muse account.

## Live checks

Changes to the wire protocol, auth or RPC code should also be checked against a real VM. Set credentials as described in the [README](README.md#credentials), then run:

```sh
node bin/muse-bridge.mjs doctor --json
```

Say in your pull request whether you ran it.

## Pull requests

- Keep each pull request to one change, with tests for new behaviour and bug fixes.
- Run `npm test` before you push. CI runs it on Linux and macOS with Node 22 and 24.
- Follow the module boundaries in [ARCHITECTURE.md](ARCHITECTURE.md): one module owns each piece of state, and the CLI and MCP server both go through `src/operations.mjs`.
- Never print, log or commit tokens, cookies or session data. Route new error and output paths through `redactSecrets`, and add a test that shows a token does not leak.
- Add a line under "Unreleased" in [CHANGELOG.md](CHANGELOG.md) for anything users will notice.

## Reporting bugs

Open an issue with the command you ran, the output with `--json`, your Node version and OS. Check the output for tokens before you paste it.
