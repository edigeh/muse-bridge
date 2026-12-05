# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.0.0] - 2026-12-04

### Added

- Noise XX + Protobuf RPC client for Muse AI VMs, with chunking, reassembly and reconnect on expired credentials.
- Credential sources: environment variables, `MUSE_CREDENTIALS_COMMAND`, and a browser snippet (`muse-bridge credentials-script`).
- `muse-bridge` CLI: `doctor`, sessions, chat, file transfer with SHA-256 checks, `install-skill` and `job run`.
- `muse-bridge-mcp` stdio MCP server with the same operations as tools.
- `product-video` VM skill and the `assemble_9x16.mjs` assembler.
- Secret redaction on every output path.

[Unreleased]: https://github.com/edigeh/muse-bridge/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/edigeh/muse-bridge/releases/tag/v1.0.0
