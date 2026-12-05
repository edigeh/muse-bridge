import { fileURLToPath } from 'node:url';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

const DEFAULT_LOCAL_SKILL_DIR = fileURLToPath(new URL('../vm-skill/product-video/', import.meta.url));

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

function schema(properties = {}, required = []) {
  const out = { type: 'object', properties, additionalProperties: false };
  if (required.length) out.required = required;
  return out;
}

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });

export const MCP_TOOLS = Object.freeze([
  {
    name: 'muse_doctor',
    description: 'Resolve credentials, connect to the Muse VM, list sessions, and round-trip a binary probe file with SHA-256 verification.',
    inputSchema: schema(),
  },
  {
    name: 'muse_sessions_list',
    description: 'List chat sessions on the Muse VM.',
    inputSchema: schema(),
  },
  {
    name: 'muse_session_start',
    description: 'Start a new isolated side-chat session on the Muse VM.',
    inputSchema: schema({ session_id: str('Optional session UUID; a random one is generated when omitted.') }),
  },
  {
    name: 'muse_fs_list',
    description: 'List a directory on the Muse VM filesystem.',
    inputSchema: schema({ path: str('Directory path on the VM (default "/").') }),
  },
  {
    name: 'muse_fs_stat',
    description: 'Stat a path on the Muse VM filesystem.',
    inputSchema: schema({ path: str('Path on the VM.') }, ['path']),
  },
  {
    name: 'muse_fs_upload',
    description: 'Upload a local file to the Muse VM and verify it by SHA-256.',
    inputSchema: schema(
      { local_path: str('Local file path to upload.'), remote_path: str('Destination path on the VM.') },
      ['local_path', 'remote_path'],
    ),
  },
  {
    name: 'muse_fs_download',
    description: 'Download a file from the Muse VM to a local path, optionally checking its SHA-256.',
    inputSchema: schema(
      {
        remote_path: str('Source path on the VM.'),
        local_path: str('Local destination path.'),
        expected_sha256: str('Optional expected lowercase hex SHA-256 of the file.'),
      },
      ['remote_path', 'local_path'],
    ),
  },
  {
    name: 'muse_chat_send',
    description: 'Send a text prompt to a Muse chat session and wait for the correlated assistant reply.',
    inputSchema: schema(
      {
        session_id: str('Chat session id.'),
        text: str('Prompt text.'),
        timeout_ms: num('Reply timeout in milliseconds (default 180000).'),
      },
      ['session_id', 'text'],
    ),
  },
  {
    name: 'muse_chat_history',
    description: 'Fetch the chat history of a Muse session.',
    inputSchema: schema({ session_id: str('Chat session id.') }, ['session_id']),
  },
  {
    name: 'muse_install_skill',
    description: 'Install the product-video custom skill onto the Muse VM and verify each file by SHA-256.',
    inputSchema: schema({ remote_dir: str('Remote skill directory (default workspace/custom-skills/product-video).') }),
  },
  {
    name: 'muse_job_run',
    description: 'Run the staged product-video job: upload the product image, generate and refine media, assemble a 9:16 video on the VM, and download it with SHA-256 verification.',
    inputSchema: schema(
      {
        image_path: str('Local product PNG path.'),
        product: str('Product name.'),
        title: str('Optional title overlay text.'),
        remote_dir: str('Optional remote working directory on the VM.'),
        out_dir: str('Optional local output directory.'),
        duration_sec: num('Optional final video duration in seconds.'),
        session_id: str('Optional existing chat session id; a fresh side chat is started when omitted.'),
        dry_run: bool('Plan the job without dispatching generation steps.'),
      },
      ['image_path', 'product'],
    ),
  },
].map((tool) => Object.freeze(tool)));

const TOOL_BY_NAME = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

const SECRET_QUERY_RE = /([?&;\s"']?(?:auth_token|notary_token|access_token|refresh_token|token|cookie|secret)=)[^&\s"';#]+/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_FIELD_RE = /((?:auth_token|notary_token|authorization|cookie|set-cookie|secret|token)["']?\s*[:=]\s*["']?)[^"',;\s}]+/gi;
const SECRET_KEY_RE = /token|cookie|secret|authorization|auth_token|notary_token/i;

/** Baseline redaction applied in addition to the injected redactSecrets. */
function baselineRedact(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return value
      .replace(SECRET_QUERY_RE, '$1[REDACTED]')
      .replace(BEARER_RE, '$1 [REDACTED]')
      .replace(SECRET_FIELD_RE, '$1[REDACTED]');
  }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => baselineRedact(item, seen));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY_RE.test(key) ? '[REDACTED]' : baselineRedact(item, seen);
  }
  return out;
}

/** Converts results into JSON-safe plain data (Buffers summarized, bigint stringified). */
function toJsonSafe(value, seen = new WeakSet()) {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { type: 'bytes', length: value.byteLength };
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => toJsonSafe(item, seen));
  if (value instanceof Map) return toJsonSafe(Object.fromEntries(value), seen);
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || typeof item === 'function') continue;
    out[key] = toJsonSafe(item, seen);
  }
  return out;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)) || id === null;
}

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function validateArguments(tool, args) {
  const { properties, required = [] } = tool.inputSchema;
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      throw new RpcError(ERR_INVALID_PARAMS, `Missing required argument "${key}" for tool ${tool.name}`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = properties[key];
    if (!prop) throw new RpcError(ERR_INVALID_PARAMS, `Unknown argument "${key}" for tool ${tool.name}`);
    if (value === undefined || value === null) continue;
    const ok = prop.type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === prop.type;
    if (!ok) throw new RpcError(ERR_INVALID_PARAMS, `Argument "${key}" for tool ${tool.name} must be a ${prop.type}`);
  }
}

const opt = (value) => (value === null ? undefined : value);

export class McpServer {
  constructor({
    connectionManager,
    operations,
    redactSecrets,
    serverInfo = { name: 'muse-bridge', version: '1.0.0' },
    localSkillDir = DEFAULT_LOCAL_SKILL_DIR,
  } = {}) {
    this.connectionManager = connectionManager;
    this.operations = operations;
    this.redactSecretsFn = typeof redactSecrets === 'function' ? redactSecrets : (value) => value;
    this.serverInfo = serverInfo;
    this.localSkillDir = localSkillDir;
  }

  redact(value) {
    let out = value;
    try {
      out = this.redactSecretsFn(value);
    } catch {
      out = value;
    }
    return baselineRedact(out);
  }

  async handleMessage(message) {
    if (Array.isArray(message)) {
      if (message.length === 0) return this.#error(null, ERR_INVALID_REQUEST, 'Invalid Request');
      const replies = await Promise.all(message.map((item) => this.handleMessage(item)));
      const nonNull = replies.filter((reply) => reply !== null);
      return nonNull.length ? nonNull : null;
    }
    if (!isPlainObject(message) || message.jsonrpc !== '2.0') {
      const id = isPlainObject(message) && isValidId(message.id) ? message.id : null;
      return this.#error(id, ERR_INVALID_REQUEST, 'Invalid Request');
    }
    const hasId = Object.hasOwn(message, 'id');
    if (typeof message.method !== 'string') {
      // A client response to a server request (result/error, no method) needs no reply.
      if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return null;
      return this.#error(hasId && isValidId(message.id) ? message.id : null, ERR_INVALID_REQUEST, 'Invalid Request');
    }
    if (hasId && !isValidId(message.id)) return this.#error(null, ERR_INVALID_REQUEST, 'Invalid Request');
    if (message.params !== undefined && !isPlainObject(message.params) && !Array.isArray(message.params)) {
      return hasId ? this.#error(message.id, ERR_INVALID_REQUEST, 'Invalid Request') : null;
    }

    if (!hasId) {
      // Notifications (notifications/initialized, notifications/cancelled, ...) never get a reply.
      return null;
    }

    const { id, method } = message;
    const params = isPlainObject(message.params) ? message.params : {};
    try {
      const result = await this.#dispatch(method, params);
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (err instanceof RpcError) return this.#error(id, err.code, this.#redactText(err.message));
      return this.#error(id, ERR_INTERNAL, this.#redactText(err?.message ?? String(err)));
    }
  }

  async #dispatch(method, params) {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: this.serverInfo,
        };
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: MCP_TOOLS };
      case 'tools/call':
        return this.#callTool(params);
      default:
        throw new RpcError(ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  async #callTool(params) {
    const { name } = params;
    const args = params.arguments ?? {};
    if (typeof name !== 'string') throw new RpcError(ERR_INVALID_PARAMS, 'tools/call requires a string "name"');
    const tool = TOOL_BY_NAME.get(name);
    if (!tool) throw new RpcError(ERR_INVALID_PARAMS, `Unknown tool: ${name}`);
    if (!isPlainObject(args)) throw new RpcError(ERR_INVALID_PARAMS, `Arguments for tool ${name} must be an object`);
    validateArguments(tool, args);

    let raw;
    try {
      raw = await this.#runTool(name, args);
    } catch (err) {
      const text = this.#redactText(`${name} failed: ${err?.message ?? String(err)}`);
      return { content: [{ type: 'text', text }], isError: true };
    }
    const safe = this.redact(toJsonSafe(raw));
    const structured = isPlainObject(safe) ? safe : { result: safe };
    return {
      content: [{ type: 'text', text: JSON.stringify(safe, null, 2) }],
      structuredContent: structured,
    };
  }

  #runTool(name, args) {
    const ops = this.operations;
    const cm = this.connectionManager;
    if (!cm) throw new Error('connectionManager is not configured');
    const withClient = (fn) => cm.withClient(fn);
    switch (name) {
      case 'muse_doctor':
        return ops.runDoctor({ connectionManager: cm });
      case 'muse_sessions_list':
        return withClient((client) => client.listSessions());
      case 'muse_session_start':
        return withClient((client) => client.startSession(opt(args.session_id)));
      case 'muse_fs_list':
        return withClient((client) => client.fsList(opt(args.path) ?? '/'));
      case 'muse_fs_stat':
        return withClient((client) => client.fsStat(args.path));
      case 'muse_fs_upload':
        return withClient((client) => ops.uploadFileVerified(client, args.local_path, args.remote_path));
      case 'muse_fs_download':
        return withClient((client) =>
          ops.downloadFileVerified(client, args.remote_path, args.local_path, {
            expectedSha256: opt(args.expected_sha256),
          }));
      case 'muse_chat_send':
        return withClient((client) =>
          client.sendAndWait({ sessionId: args.session_id, text: args.text, timeoutMs: opt(args.timeout_ms) }));
      case 'muse_chat_history':
        return withClient((client) => client.chatHistory(args.session_id));
      case 'muse_install_skill':
        return withClient((client) =>
          ops.installProductVideoSkill(client, {
            localSkillDir: this.localSkillDir,
            remoteDir: opt(args.remote_dir),
          }));
      case 'muse_job_run': {
        const jobOpts = {
          imagePath: args.image_path,
          product: args.product,
          title: opt(args.title),
          remoteDir: opt(args.remote_dir),
          outDir: opt(args.out_dir),
          durationSec: opt(args.duration_sec),
          sessionId: opt(args.session_id),
          dryRun: args.dry_run === true,
        };
        if (jobOpts.dryRun) return ops.runProductVideoJob(null, jobOpts);
        return withClient((client) => ops.runProductVideoJob(client, jobOpts));
      }
      default:
        throw new RpcError(ERR_INVALID_PARAMS, `Unknown tool: ${name}`);
    }
  }

  #redactText(text) {
    const out = this.redact(String(text));
    return typeof out === 'string' ? out : JSON.stringify(out);
  }

  #error(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  /**
   * Reads newline-delimited (or Content-Length framed) JSON-RPC from stdin and
   * writes one JSON line per response to stdout. stdout carries protocol only.
   */
  attachStdio(stdin, stdout, stderr) {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let writeChain = Promise.resolve();
    const inFlight = new Set();
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });

    const log = (text) => {
      if (!stderr) return;
      try {
        stderr.write(`[muse-bridge-mcp] ${this.#redactText(text)}\n`);
      } catch {
        // stderr unavailable; never fall back to stdout.
      }
    };

    const write = (payload) => {
      const line = `${JSON.stringify(payload)}\n`;
      writeChain = writeChain.then(() => new Promise((resolve) => {
        if (stdout.destroyed || stdout.writableEnded) return resolve();
        try {
          stdout.write(line, (err) => {
            if (err) log(`stdout write failed: ${err.message}`);
            resolve();
          });
        } catch (err) {
          log(`stdout write failed: ${err.message}`);
          resolve();
        }
      }));
      return writeChain;
    };

    const handleText = (text) => {
      if (!text.trim()) return;
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        track(write({ jsonrpc: '2.0', id: null, error: { code: ERR_PARSE, message: 'Parse error' } }));
        return;
      }
      track(
        this.handleMessage(message)
          .then((reply) => (reply === null ? undefined : write(reply)))
          .catch((err) => {
            log(`internal error: ${err?.message ?? err}`);
            const id = isPlainObject(message) && isValidId(message.id) ? message.id : null;
            return write(this.#error(id, ERR_INTERNAL, 'Internal error'));
          }),
      );
    };

    const track = (promise) => {
      inFlight.add(promise);
      promise.finally(() => inFlight.delete(promise));
    };

    const HEADER_RE = /^content-length:/i;

    // Returns true when a full message was consumed; false when more bytes are needed.
    const consumeOne = (final) => {
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0a || buffer[start] === 0x0d || buffer[start] === 0x20 || buffer[start] === 0x09)) start += 1;
      if (start > 0) buffer = buffer.subarray(start);
      if (buffer.length === 0) return false;

      const head = buffer.subarray(0, Math.min(buffer.length, 16)).toString('latin1');
      if (HEADER_RE.test(head) || (!final && head.length < 15 && 'content-length:'.startsWith(head.toLowerCase()))) {
        if (!HEADER_RE.test(head)) return false; // partial header prefix; wait for more bytes
        let sepIdx = buffer.indexOf('\r\n\r\n');
        let sepLen = 4;
        const lfIdx = buffer.indexOf('\n\n');
        if (lfIdx !== -1 && (sepIdx === -1 || lfIdx < sepIdx)) { sepIdx = lfIdx; sepLen = 2; }
        if (sepIdx === -1) {
          if (final) {
            track(write({ jsonrpc: '2.0', id: null, error: { code: ERR_PARSE, message: 'Parse error' } }));
            buffer = Buffer.alloc(0);
          }
          return false;
        }
        const headers = buffer.subarray(0, sepIdx).toString('latin1');
        const match = /content-length:\s*(\d+)/i.exec(headers);
        if (!match) {
          buffer = buffer.subarray(sepIdx + sepLen);
          track(write({ jsonrpc: '2.0', id: null, error: { code: ERR_PARSE, message: 'Parse error' } }));
          return true;
        }
        const length = Number(match[1]);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + length) {
          if (final) {
            buffer = Buffer.alloc(0);
            track(write({ jsonrpc: '2.0', id: null, error: { code: ERR_PARSE, message: 'Parse error' } }));
          }
          return false;
        }
        const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        buffer = buffer.subarray(bodyStart + length);
        handleText(body);
        return true;
      }

      const nl = buffer.indexOf(0x0a);
      if (nl === -1) {
        if (!final) return false;
        const text = buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        handleText(text);
        return false;
      }
      const text = buffer.subarray(0, nl).toString('utf8');
      buffer = buffer.subarray(nl + 1);
      handleText(text);
      return true;
    };

    const drain = (final = false) => {
      while (consumeOne(final)) { /* keep consuming */ }
    };

    const onData = (chunk) => {
      if (closed) return;
      buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
      drain(false);
    };

    let finishing = null;
    const finish = () => {
      if (finishing) return finishing;
      closed = true;
      stdin.off?.('data', onData);
      stdin.off?.('end', onEnd);
      stdin.off?.('close', onEnd);
      stdin.off?.('error', onError);
      finishing = (async () => {
        while (inFlight.size) await Promise.allSettled([...inFlight]);
        await writeChain;
        resolveDone();
      })();
      return finishing;
    };

    function onEnd() {
      if (closed) return;
      drain(true);
      finish();
    }

    const onError = (err) => {
      log(`stdin error: ${err?.message ?? err}`);
      onEnd();
    };

    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.on('error', onError);
    stdin.resume?.();

    return {
      done,
      // Stops reading (unparsed partial input is discarded) and resolves after in-flight replies flush.
      close: () => {
        if (!closed) stdin.pause?.();
        return finish();
      },
    };
  }
}
