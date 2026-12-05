# Muse Bridge Architecture

## Overview

muse-bridge is a Node 22 ESM bridge to a Muse AI VM (`wss://hatch.metaaivm.com/v1/noise`). It ships four parts:

1. A `Noise_XX_25519_AESGCM_SHA256` + Protobuf RPC library with in-memory credential handling.
2. A job orchestration library and CLI at `bin/muse-bridge.mjs`.
3. A stdio JSON-RPC 2.0 MCP server at `bin/muse-bridge-mcp.mjs`.
4. A persistent VM custom skill at `vm-skill/product-video/` installed to `workspace/custom-skills/product-video/`.

No secret, cookie, auth token, or notary token may be printed to stdout/stderr or written to disk.

## Design

### Shape A: Monolithic session client

One `MuseBridge` class owns credential resolution, Noise XX handshake state, Protobuf framing, WebSocket multiplexing, assistant-reply polling, job state transitions, skill uploads, and adapter formatting.

Tradeoffs:
- Reply correlation and job transitions become coupled to WebSocket I/O, forcing socket mocks for pure logic tests.
- Reconnect-on-expiry logic mixes credential state with active job state.
- CLI and MCP adapters reach into shared mutable internals.

### Shape B: Pure core with single-owner boundaries (chosen)

Each state domain has one owner, business logic lives in pure modules, and adapters share one operations layer.

State ownership table:

| State | Sole owner | Module |
| --- | --- | --- |
| Noise XX handshake keys, hash, chaining key, AES-GCM nonce counters | `NoiseInitiator`, `CipherState` | `src/noise.mjs` |
| Protobuf frame encoding, chunking (max 65,489 B, 256 chunks), reassembly (max 16 pending) | `encode`, `decode`, `fragmentServiceRequest`, `FrameReassembler` | `src/protobuf.mjs` |
| Credential resolution (explicit, env, credentials command, custom minter), browser credential script, secret redaction | `resolveCredentials`, `credentialsFromCommand`, `browserCredentialExpression`, `redactSecrets` | `src/auth.mjs` |
| Assistant reply correlation (explicit links + `seq`/timestamp fallback) | `createReplyTracker` | `src/reply_matcher.mjs` |
| Live WebSocket, stream ID counter, active stream map, reconnect lifecycle | `MuseRpcClient`, `ConnectionManager` | `src/rpc.mjs` |
| Product-video job step graph, snapshot tracking, prompt generation | `createJobState`, `legalActions`, `reduceJobState`, `buildStepPrompt` | `src/pipeline.mjs` |
| Reusable high-level workflows (`doctor`, `install-skill`, `upload`, `download`, `job run`) | Operations module | `src/operations.mjs` |
| CLI argument parsing and stdout/stderr formatting | CLI adapter | `src/cli.mjs`, `bin/muse-bridge.mjs` |
| JSON-RPC 2.0 stdio framing, tool registry, MCP dispatch | MCP server | `src/mcp.mjs`, `bin/muse-bridge-mcp.mjs` |
| Deterministic 9:16 video framing, loudnorm, frame extraction, SHA-256 manifest | VM skill + assembler | `vm-skill/product-video/` |

Why Shape B wins:
- Every piece of state has one owner.
- Every task (`doctor`, `install-skill`, `fs`, `sessions`, `chat`, `job`) has one implementation shared by CLI, MCP, and library callers.
- Callers do not know about Noise nonces, Protobuf wire types, credential sources, or empty `reply_to_message_id` history quirks.
- Modules have disjoint responsibilities, so each can be tested and changed on its own.

## File layout

```text
muse-bridge/
  ARCHITECTURE.md
  package.json
  bin/
    muse-bridge.mjs
    muse-bridge-mcp.mjs
  src/
    index.mjs
    noise.mjs
    protobuf.mjs
    auth.mjs
    reply_matcher.mjs
    rpc.mjs
    pipeline.mjs
    operations.mjs
    cli.mjs
    mcp.mjs
  vm-skill/
    product-video/
      SKILL.md
      assemble_9x16.mjs
  test/
    wire_rpc.test.mjs
    pipeline_cli.test.mjs
    mcp.test.mjs
    vm_skill.test.mjs
```

## Module contracts and exported signatures

### Slice 1: Core wire, auth, reply matcher, and live RPC

#### `src/noise.mjs`

- `export class CipherState`
  - `constructor(key: Buffer)`
  - `encrypt(aad: Buffer, plaintext: Buffer): Buffer`
  - `decrypt(aad: Buffer, ciphertextWithTag: Buffer): Buffer`
  - Uses 12-byte IV (`4 zero bytes || uint64 BE counter`), 16-byte GCM tag, poisons cipher permanently on auth failure or counter >= `Number.MAX_SAFE_INTEGER`.
- `export class NoiseInitiator`
  - `constructor(ephemeral?: KeyObject, localStatic?: KeyObject)`
  - Initializes `ck` with 32-byte zero-padded ASCII `"Noise_XX_25519_AESGCM_SHA256"`, `h = SHA256(ck)` (empty prologue hashed via `SHA256(ck || empty)`).
  - `first(payload?: Buffer): Buffer`
  - `second(message: Buffer): Buffer`
  - `third(payload?: Buffer): Buffer`
  - `split(): { send(plain: Buffer): Buffer, receive(cipher: Buffer): Buffer }` (zeroes `ck` and `h` after split).
- `export function buildHandshakePayload(): Buffer`
  - Returns `Buffer.concat([Buffer.from([0x0a, 32]), randomBytes(32)])`.

#### `src/protobuf.mjs`

- `export const SERVICES = Object.freeze({ daemon: 0, sentinel: 1, vault: 2, authd: 3, ssh_access: 4, yolk: 5 })`
- `export const MAX_CHUNK_BYTES = 65489`
- `export const MAX_CHUNKS = 256`
- `export const MAX_PENDING_ASSEMBLIES = 16`
- `export function encode(type: string, object: Record<string, unknown>): Buffer`
- `export function decode(type: string, input: Buffer | Uint8Array): Record<string, unknown>`
  - Supports `NoiseTransportFrame`, `ServiceRequest`, `ServiceResponse`, `ServiceFrame`, `ApplicationRequest`, `ApplicationResponse`, `Header`, `BodyChunk`, `Reset`.
  - `NoiseTransportFrame` encodes explicitly present fields including `chunk_index: 0`. Other messages omit default-zero scalars and empty byte/string fields.
  - `ServiceFrame` enforces oneof for fields 2..5 (`request`, `response`, `body_chunk`, `reset`).
- `export function fragmentServiceRequest(service: number | string, serviceFrameBytes: Buffer): Buffer[]`
- `export class FrameReassembler`
  - `push(rawFrameBytes: Buffer | Uint8Array): Buffer | null`

#### `src/auth.mjs`

- `export function redactSecrets(input: unknown): unknown`
  - Deeply strips or masks keys matching `/token|cookie|secret|authorization|auth_token|notary_token/i` and redacts query params `auth_token=...` and `notary_token=...` in strings.
- `export function sanitizeUrl(url: string): string`
  - Replaces `auth_token` and `notary_token` query values with `[REDACTED]`.
- `export async function resolveCredentials(options?: { credentials?: MuseCredentials, env?: Record<string, string>, wakeIfNeeded?: boolean, mintFn?: Function, commandFn?: Function }): Promise<MuseCredentials>`
  - Precedence: explicit `options.credentials`; env (`MUSE_VM_ID` + `MUSE_AUTH_TOKEN`, optional `MUSE_NOTARY_TOKEN`, `MUSE_APP_ID`); `MUSE_CREDENTIALS_COMMAND`; a caller-supplied `mintFn`. With none of these it throws `MISSING_CREDENTIALS_MESSAGE`, which lists the options.
  - Tokens are non-enumerable properties, so `JSON.stringify`, spreads and `console.log` skip them.
- `export async function credentialsFromCommand(command: string, options?: { timeoutMs?: number, execFn?: Function }): Promise<MuseCredentials>`
  - Runs the command through the platform shell and parses one JSON object from stdout (`vmId`/`vm_id`, `token`/`auth_token`, optional `notaryToken`, `vmName`, `endpointUrl`, `appId`). The connection manager calls it again on every reconnect, so it can refresh expired tokens.
  - Failures report only the exit reason, never the command's output.
- `export function browserCredentialExpression(options?: { wakeIfNeeded?: boolean }): string`
  - A JavaScript expression for a signed-in `https://muse.ai` page (DevTools, Playwright/Puppeteer `page.evaluate`, a userscript). It fetches `/api/session`, optionally `/api/hatch/vm/wake` when `vm_state !== 'RUNNING'`, `/api/hatch/token`, and falls back to `/api/hatch/noise-notary-token`. It resolves to `{ vmId, vmName, vmType, vmState, endpointUrl, wakeStatus, token, notaryToken }`.
- `export function browserConsoleSnippet(options?: { wakeIfNeeded?: boolean }): string`
  - Wraps the expression for the DevTools console and prints `export MUSE_…=` lines. `muse-bridge credentials-script` prints it.

#### `src/reply_matcher.mjs`

- `export function normalizeChatRow(row: Record<string, unknown>): Record<string, unknown>`
- `export function createReplyTracker({ sessionId, messageId, sentAtMs }: { sessionId: string, messageId: string, sentAtMs?: number })`
  - Returns `{ observeRow(rawRow, source: 'subscribe' | 'history'), scanHistory(chatEvents: unknown[]), getFallback() }`.
  - Correlates assistant replies in an isolated side chat:
    1. Matches explicit `reply_to_message_id === messageId` or `parent_message_id === messageId`.
    2. When both link fields are empty (real Hatch VM behavior), matches the assistant turn ordered strictly after the user message by `seq` (or `occurred_at_ms >= anchor`) and before any subsequent user turn (`nextUser`).
    3. Ignores deleted rows (`state === 'DELETED'`), non-terminal `delta.*` events, and in-progress statuses (`pending`, `streaming`, `in_progress`, `running`).
    4. Detects failed statuses (`failed`, `interrupted`, `cancelled`, `canceled`).
    5. Prefers text rows (`display_text_ready !== false` and non-empty `display_text`) while retaining attachment-only rows as fallback.

#### `src/rpc.mjs`

- `export const GATEWAY_HOST = 'hatch.metaaivm.com'`
- `export const GATEWAY_PATH = '/v1/noise'`
- `export const DEFAULT_APP_ID = 'hatch-web'`
- `export class MuseRpcClient`
  - `constructor(creds: MuseCredentials, options?: { WebSocketImpl?: typeof WebSocket, gatewayHost?: string, gatewayPath?: string })`
  - `get connected(): boolean`
  - `get handshakeMs(): number`
  - `get vmId(): string` (never exposes token getters or enumerable secret fields)
  - `async connect(timeoutMs?: number): Promise<{ handshakeMs: number, msg2Bytes: number, msg2PayloadBytes: number }>`
  - `close(): void`
  - `async request(verb: string, path: string, options?: { body?: unknown, headers?: Array<{key: string, value: string}>, service?: string | number, binary?: boolean, timeoutMs?: number }): Promise<{ status: number, headers: Record<string, string>, body?: Buffer, text?: string, json?: unknown }>`
  - `async streamEvents(verb: string, path: string, options?: { body?: unknown, headers?: Array<{key: string, value: string}>, service?: string | number, timeoutMs?: number, onEvent?: Function, signal?: AbortSignal, collect?: boolean }): Promise<{ status: number, headers: Record<string, string>, rawText: string, events: unknown[], timedOut: boolean }>`
  - High-level RPC methods:
    - `listSessions()` -> `GET /api/session/list`
    - `listSkills()` -> `GET /skills`
    - `fsList(path = '/')` -> `POST /fs/list`
    - `fsStat(path)` -> `POST /fs/stat`
    - `fsRead(path, { offset = 0, len = 1048576 } = {})` -> `POST /fs/read`
    - `fsLibrary({ preset = 'media', limit = 20, offset = 0 } = {})` -> `POST /fs/library`
    - `fsWrite(path, data, { chunkBytes = 524288 } = {})` -> chunked `POST /fs/write` (`data_base64`, `overwrite`, `append`, `create_parent`)
    - `fsRaw(path)` -> `GET /fs/raw/<encodedPath>` (`binary: true`, `timeoutMs: 120000`)
    - `fsDelete(path, { recursive = false } = {})` -> `POST /fs/delete`
    - `startSession(sessionId = randomUUID())` -> `POST /session/start` returning `{ ...res, sessionId }`
    - `archiveSession(sessionId)` -> `POST /session/archive`
    - `deleteSession(sessionId)` -> `POST /session/delete`
    - `chatHistory(sessionId, { timeoutMs = 30000 } = {})` -> `GET /chat/history?session_id=...`
    - `chatSubscribe(sessionId, onEvent, { timeoutMs = 180000, signal, afterStreamSeq = 0, afterChatEventSeq = 0 } = {})`
    - `chatStream({ sessionId, items, text, timeoutMs = 180000, onEvent = null })`
    - `waitForAssistantReply({ sessionId, messageId, sentAtMs, timeoutMs = 180000 })` (races `chatSubscribe` and `chatHistory` polling using `createReplyTracker`)
    - `sendAndWait({ sessionId, items, text, timeoutMs = 180000 })`
- `export class ConnectionManager`
  - `constructor(options?: { resolveCredsFn?: Function, createClientFn?: Function, connectTimeoutMs?: number })`
  - `async getClient({ forceRefresh = false } = {}): Promise<{ client: MuseRpcClient, meta: { vmId: string, vmType: string, mintMs: number | null, handshakeMs: number } }>`
  - `async withClient<T>(fn: (client: MuseRpcClient, meta: object) => Promise<T>): Promise<T>` (retries once with `forceRefresh: true` if disconnected or HTTP 401/403)
  - `close(): void`

### Slice 2: Pipeline state machine, high-level operations, and CLI

#### `src/pipeline.mjs`

- `export const STEPS = Object.freeze(['connect', 'upload_asset', 'generate_image', 'iterate_image', 'generate_video', 'iterate_video', 'edit_vm_9x16', 'download_verify'])`
- `export const LIVE_LIMITS = Object.freeze({ maxImageCallsPerMessage: 4, maxSuccessfulVideosPerMessage: 6, observedNativeVideoSeconds: 10, resume_from_snapshot_id: true, style_preset: ['product_try_on', 'product_try_on_head_and_shoulders'], ffmpeg: '8.1.2' })`
- `export function createJobState({ outputDir, product, title, durationSec = 6, dryRun = false } = {})`
- `export function legalActions(state)`
- `export function reduceJobState(state, action)`
- `export function buildStepPrompt(step, state)`
  - Produces structured prompts referencing `~/workspace/custom-skills/product-video/SKILL.md`, explicit `output_format: "png"`, home-relative `output_dir`, `resume_from_snapshot_id` for refinement steps, and `assemble_9x16.mjs` for `edit_vm_9x16`.
- `export function parseJsonReply(text: string): Record<string, unknown>`
  - Extracts and parses JSON object from raw or fenced assistant text.

#### `src/operations.mjs`

- `export const DEFAULT_REMOTE_SKILL_DIR = 'workspace/custom-skills/product-video'`
- `export const SKILL_FILES = Object.freeze(['SKILL.md', 'assemble_9x16.mjs'])`
- `export function sha256Hex(buffer: Buffer | Uint8Array): string`
- `export async function runDoctor({ connectionManager, probePrefix = 'workspace/user/.muse-bridge-doctor' }): Promise<DoctorReport>`
  - Connects via `connectionManager`, calls `listSessions()`, writes a deterministic binary probe via `fsWrite`, verifies `fsStat` size and `fsRaw` SHA-256, deletes the probe via `fsDelete`, and returns `{ ok: true, vmId, mintMs, handshakeMs, sessionCount, probeBytes, probeSha256, writeMs, readMs, deleteStatus }`.
- `export async function installProductVideoSkill(client, { localSkillDir, remoteDir = DEFAULT_REMOTE_SKILL_DIR } = {}): Promise<InstallSkillReport>`
  - Uploads every file in `SKILL_FILES` to `${remoteDir}/${file}` via `fsWrite`, downloads each via `fsRaw`, asserts exact byte length and SHA-256 equality, and returns `{ ok: true, remoteDir, files: [{ name, remotePath, bytes, sha256, verified: true }] }`.
- `export async function uploadFileVerified(client, localPath, remotePath): Promise<{ ok: true, localPath, remotePath, bytes, sha256, writeMs }>`
- `export async function downloadFileVerified(client, remotePath, localPath, { expectedSha256 } = {}): Promise<{ ok: true, remotePath, localPath, bytes, sha256, downloadMs }>`
- `export async function runProductVideoJob(client, options): Promise<JobReport>`
  - Runs the staged pipeline in an isolated side chat (`startSession` unless `sessionId` provided): uploads input PNG, dispatches generation and 9:16 assembly steps (or dry-run plan when `dryRun: true`), downloads `final_9x16.mp4` and `manifest.json` via `fsRaw`, verifies SHA-256 against the manifest, and returns full report.

#### `src/cli.mjs` and `bin/muse-bridge.mjs`

- `export function parseCliArgs(argv: string[]): ParsedCommand`
  - Commands:
    - `doctor [--json]`
    - `install-skill [--remote-dir <path>] [--local-dir <path>] [--json]`
    - `sessions list [--json]`
    - `sessions start [--id <uuid>] [--json]`
    - `sessions archive <sessionId> [--json]`
    - `sessions delete <sessionId> [--json]`
    - `fs list [path] [--json]`
    - `fs stat <path> [--json]`
    - `fs upload <localPath> <remotePath> [--json]`
    - `fs download <remotePath> <localPath> [--sha256 <hex>] [--json]`
    - `fs delete <path> [--recursive] [--json]`
    - `chat send --session <id> (--text <prompt> | --file <path>) [--timeout-ms <ms>] [--json]`
    - `chat history <sessionId> [--json]`
    - `job run --image <localPng> --product <name> [--title <text>] [--remote-dir <dir>] [--out-dir <dir>] [--duration <sec>] [--session <id>] [--dry-run] [--json]`
    - `help` / `--help`
- `export async function runCli(argv: string[], deps?: { connectionManager, operations, stdout, stderr }): Promise<number>`
- `bin/muse-bridge.mjs`: executable Node 22 ESM entrypoint (`#!/usr/bin/env node`), wires real `ConnectionManager` and `operations`, closes connection in `finally`, sets `process.exitCode`.

### Slice 3: Stdio JSON-RPC 2.0 MCP server

#### `src/mcp.mjs` and `bin/muse-bridge-mcp.mjs`

- `export const MCP_PROTOCOL_VERSION = '2024-11-05'`
- `export const MCP_TOOLS`: tool definitions with JSON Schema `inputSchema` for:
  1. `muse_doctor`: `{}`
  2. `muse_sessions_list`: `{}`
  3. `muse_session_start`: `{ session_id?: string }`
  4. `muse_fs_list`: `{ path?: string }`
  5. `muse_fs_stat`: `{ path: string }`
  6. `muse_fs_upload`: `{ local_path: string, remote_path: string }`
  7. `muse_fs_download`: `{ remote_path: string, local_path: string, expected_sha256?: string }`
  8. `muse_chat_send`: `{ session_id: string, text: string, timeout_ms?: number }`
  9. `muse_chat_history`: `{ session_id: string }`
  10. `muse_install_skill`: `{ remote_dir?: string }`
  11. `muse_job_run`: `{ image_path: string, product: string, title?: string, remote_dir?: string, out_dir?: string, duration_sec?: number, session_id?: string, dry_run?: boolean }`
- `export class McpServer`
  - `constructor({ connectionManager, operations, serverInfo? })`
  - `async handleMessage(message: unknown): Promise<object | null>`
    - Handles `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
    - Returns valid JSON-RPC 2.0 responses (`{ jsonrpc: '2.0', id, result }` or `{ jsonrpc: '2.0', id, error: { code, message } }`). Notifications without `id` return `null`.
    - Tool execution errors return MCP tool error payloads (`{ content: [{ type: 'text', text }], isError: true }`) with secrets redacted.
  - `attachStdio(stdin, stdout, stderr): { close(): void }`
    - Reads newline-delimited JSON-RPC 2.0 messages from `stdin` (also tolerates `Content-Length:` headers if sent by older clients).
    - Serializes outbound writes strictly as one JSON line per response on `stdout`. Never writes logs to `stdout`.
- `bin/muse-bridge-mcp.mjs`: executable Node 22 ESM entrypoint (`#!/usr/bin/env node`), wires real `ConnectionManager` and `operations`, attaches `process.stdin`/`process.stdout`/`process.stderr`, closes `connectionManager` on stdin close, SIGINT, or SIGTERM.

### Slice 4: Persistent VM video-production skill

#### `vm-skill/product-video/SKILL.md`

Installed on the VM at `~/workspace/custom-skills/product-video/SKILL.md`. Standardizes:
1. Input layout in a home-relative working directory (no `~` or `$VAR` in tool `output_dir`).
2. `media.generate_image`: max 4 calls per message, `output_format: "png"`, ordered `prompt` array with `{ kind: "image", value: "<path>" }` + `{ kind: "text", value: "..." }`, explicit vertical margin instructions, recording `snapshot_id` for `resume_from_snapshot_id`.
3. `media.generate_video`: max 6 successful calls per message including delegated subagents, noting ~10s native output length, recording `snapshot_id` for `resume_from_snapshot_id`.
4. Deterministic 9:16 assembly via `node ~/workspace/custom-skills/product-video/assemble_9x16.mjs`.
5. Visual QA of `frame_start.png`, `frame_mid.png`, and `frame_end.png` to confirm headroom above the product top/cap, visible base margin, legible label, and clean title overlay.
6. Final `manifest.json` verification with SHA-256 hashes, `ffprobe` metrics, loudness measurements, and call logs.

#### `vm-skill/product-video/assemble_9x16.mjs`

Zero-dependency ESM script compatible with Node 22 and VM Node 24 + `ffmpeg 8.1.2`.
- Pure exports for deterministic testing:
  - `export function escapeDrawtext(text: string): string`
  - `export function buildFilterGraph({ width = 720, height = 1280, fgWidth = 680, fgHeight = 960, fgYOffset = -40, blurSigma = 24, title = '', fontPath = '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf', titleSize = 52, titleBottomMargin = 140 }): string`
    - Builds a two-layer filtergraph: `[0:v]split=2[bg][fg]`; `[bg]` scales to cover `width:height`, center-crops to `width:height`, blurs with `gblur`, dims slightly; `[fg]` scales to fit inside `fgWidth:fgHeight` with `force_original_aspect_ratio=decrease` (preserving 100% of tall product headroom with zero cropping); overlays `[fg]` centered over `[bg]`; appends `drawtext` when `title` is non-empty and font exists.
  - `export function buildFfmpegArgs({ inputPath, outputPath, durationSec = 6, fps = 24, hasAudio = true, normalizeAudio = true, filterGraph }): string[]`
    - Produces `-y -i <input> -t <durationSec> -filter_complex <filterGraph> -map [vout] ... -c:v libx264 -pix_fmt yuv420p -r <fps> -movflags +faststart`.
    - When `hasAudio && normalizeAudio`: `-map 0:a:0 -af loudnorm=I=-16:TP=-1.5:LRA=11 -c:a aac -b:a 128k -ar 48000`.
    - When `!hasAudio`: omits audio map cleanly (or injects silent track if requested via `--ensure-audio`).
  - `export function parseAssemblerArgs(argv: string[]): AssemblerOptions`
  - `export async function probeMedia(filePath: string, execFileFn?: Function): Promise<ProbeSummary>`
  - `export async function computeSha256(filePath: string): Promise<{ bytes: number, sha256: string }>`
  - `export async function assembleVideo(options: AssemblerOptions): Promise<ManifestReport>`
    - Probes input, runs `ffmpeg`, extracts `frame_start.png` (`0.2s`), `frame_mid.png` (`duration / 2`), and `frame_end.png` (`max(0, duration - 0.2)`), probes output, writes `manifest.json` with SHA-256 digests and stream metadata.

## Verification

Live checks need credentials for a Muse AI VM (see README).

1. Unit tests (`npm test`): deterministic tests across `test/wire_rpc.test.mjs`, `test/pipeline_cli.test.mjs`, `test/mcp.test.mjs`, and `test/vm_skill.test.mjs`.
2. Live `doctor`: `node bin/muse-bridge.mjs doctor --json` proves credential resolution, `Noise_XX` handshake, `sessions.list`, binary `fs.write` -> `fs.raw` SHA-256 roundtrip, and probe cleanup.
3. Live `install-skill`: `node bin/muse-bridge.mjs install-skill --json` uploads `SKILL.md` and `assemble_9x16.mjs` to `workspace/custom-skills/product-video/` and verifies SHA-256 via `fs.raw`.
4. Live MCP stdio end-to-end: pipe JSON-RPC 2.0 `initialize`, `tools/list`, `tools/call` (`muse_doctor` and `muse_fs_list`) to `node bin/muse-bridge-mcp.mjs` and assert live VM responses.
5. Live isolated side chat: create one side chat via `session.start`, send one prompt asking Muse to confirm `~/workspace/custom-skills/product-video/SKILL.md` is visible, and verify `sendAndWait` receives the correlated assistant reply.
