// CLI adapter: argument parsing, dispatch to the shared operations layer, and output formatting.
import { readFile } from 'node:fs/promises';
import * as defaultOperations from './operations.mjs';
import { checkedRpc, replyText } from './operations.mjs';
import { browserConsoleSnippet } from './auth.mjs';

export const USAGE = `Usage: muse-bridge <command> [options]

Commands:
  doctor                                         Credentials, handshake, sessions.list and fs probe roundtrip
  credentials-script                             Print a browser console snippet that reads Muse credentials
  install-skill [--remote-dir <p>] [--local-dir <p>]
                                                 Upload and SHA-256 verify the product-video skill
  sessions list
  sessions start [--id <uuid>]
  sessions archive <sessionId>
  sessions delete <sessionId>
  fs list [path]
  fs stat <path>
  fs upload <localPath> <remotePath>
  fs download <remotePath> <localPath> [--sha256 <hex>]
  fs delete <path> [--recursive]
  chat send --session <id> (--text <prompt> | --file <path>) [--timeout-ms <ms>]
  chat history <sessionId>
  job run --image <png> --product <name> [--title <t>] [--remote-dir <d>] [--out-dir <d>]
          [--duration <sec>] [--session <id>] [--timeout-ms <ms>] [--dry-run]
  help

Global options:
  --json      Print machine-readable JSON
  --help, -h  Show this help
`;

const VALUE_FLAGS = new Set([
  'remote-dir', 'local-dir', 'id', 'sha256', 'session', 'text', 'file', 'timeout-ms',
  'image', 'product', 'title', 'out-dir', 'duration',
]);
const BOOLEAN_FLAGS = new Set(['json', 'recursive', 'dry-run', 'help']);

const SUBCOMMANDS = {
  sessions: ['list', 'start', 'archive', 'delete'],
  fs: ['list', 'stat', 'upload', 'download', 'delete'],
  chat: ['send', 'history'],
  job: ['run'],
};

// Positional arity per command: [min, max].
const ARITY = {
  doctor: [0, 0],
  'credentials-script': [0, 0],
  'install-skill': [0, 0],
  help: [0, 0],
  'sessions list': [0, 0],
  'sessions start': [0, 0],
  'sessions archive': [1, 1],
  'sessions delete': [1, 1],
  'fs list': [0, 1],
  'fs stat': [1, 1],
  'fs upload': [2, 2],
  'fs download': [2, 2],
  'fs delete': [1, 1],
  'chat send': [0, 0],
  'chat history': [1, 1],
  'job run': [0, 0],
};

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const camel = (flag) => flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function positiveNumber(value, flag) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new CliUsageError(`--${flag} must be a positive number`);
  return n;
}

export function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  const args = [...argv];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = arg.slice(2, eq === -1 ? undefined : eq);
      if (BOOLEAN_FLAGS.has(name)) {
        if (eq !== -1) throw new CliUsageError(`--${name} does not take a value`);
        flags[camel(name)] = true;
      } else if (VALUE_FLAGS.has(name)) {
        let value;
        if (eq !== -1) value = arg.slice(eq + 1);
        else {
          value = args[i + 1];
          if (value === undefined || value.startsWith('--')) throw new CliUsageError(`--${name} requires a value`);
          i += 1;
        }
        flags[camel(name)] = value;
      } else {
        throw new CliUsageError(`Unknown option --${name}`);
      }
      continue;
    }
    positionals.push(arg);
  }

  const json = Boolean(flags.json);
  const [command, ...rest] = positionals;
  if (!command || command === 'help' || flags.help) {
    return { command: 'help', action: null, positionals: [], options: {}, json };
  }
  let action = null;
  let operands = rest;
  if (SUBCOMMANDS[command]) {
    action = rest[0];
    if (!action) throw new CliUsageError(`${command} requires a subcommand: ${SUBCOMMANDS[command].join('|')}`);
    if (!SUBCOMMANDS[command].includes(action)) {
      throw new CliUsageError(`Unknown ${command} subcommand "${action}" (expected ${SUBCOMMANDS[command].join('|')})`);
    }
    operands = rest.slice(1);
  } else if (!ARITY[command]) {
    throw new CliUsageError(`Unknown command "${command}"`);
  }
  const key = action ? `${command} ${action}` : command;
  const [min, max] = ARITY[key];
  if (operands.length < min) throw new CliUsageError(`${key} requires ${min} argument${min === 1 ? '' : 's'}`);
  if (operands.length > max) throw new CliUsageError(`${key} got unexpected argument "${operands[max]}"`);

  const options = { ...flags };
  delete options.json;
  delete options.help;
  if (options.timeoutMs !== undefined) options.timeoutMs = positiveNumber(options.timeoutMs, 'timeout-ms');
  if (options.duration !== undefined) options.duration = positiveNumber(options.duration, 'duration');
  if (options.sha256 !== undefined && !/^[0-9a-fA-F]{64}$/.test(options.sha256)) {
    throw new CliUsageError('--sha256 must be 64 hex digits');
  }

  if (key === 'chat send') {
    if (!options.session) throw new CliUsageError('chat send requires --session <id>');
    if (Boolean(options.text) === Boolean(options.file)) {
      throw new CliUsageError('chat send requires exactly one of --text or --file');
    }
  }
  if (key === 'job run') {
    if (!options.image) throw new CliUsageError('job run requires --image <localPng>');
    if (!options.product) throw new CliUsageError('job run requires --product <name>');
  }
  return { command, action, positionals: operands, options, json };
}

// Last-resort scrub so credential-shaped strings never reach the terminal even if `redact` is a no-op.
function scrubString(text) {
  return String(text)
    .replace(/((?:auth_token|notary_token|access_token|token|cookie|authorization)\s*[=:]\s*)("?)[^\s&"',;]+/gi, '$1$2[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [REDACTED]');
}

function scrubDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubString(value);
  if (!value || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = /token|cookie|secret|authorization|password/i.test(k) ? '[REDACTED]' : scrubDeep(v, seen);
  }
  return out;
}

function rpcPayload(res) {
  const data = res?.json?.result ?? res?.json;
  return data ?? (res?.text ? res.text : null);
}

async function execute(parsed, { connectionManager, operations }) {
  const { command, action, positionals: pos, options: o } = parsed;
  const withClient = (fn) => {
    if (!connectionManager) throw new Error('No connection manager configured');
    return connectionManager.withClient(fn);
  };
  switch (command) {
    case 'doctor':
      if (!connectionManager) throw new Error('No connection manager configured');
      return operations.runDoctor({ connectionManager });
    case 'install-skill':
      return withClient((client) => operations.installProductVideoSkill(client, {
        ...(o.localDir ? { localSkillDir: o.localDir } : {}),
        ...(o.remoteDir ? { remoteDir: o.remoteDir } : {}),
      }));
    case 'sessions':
      return withClient(async (client) => {
        if (action === 'list') return { ok: true, sessions: rpcPayload(checkedRpc(await client.listSessions(), 'sessions.list')) };
        if (action === 'start') {
          const res = checkedRpc(await client.startSession(o.id), 'session.start');
          return { ok: true, sessionId: res.sessionId, status: res.status };
        }
        const [sessionId] = pos;
        const res = action === 'archive' ? await client.archiveSession(sessionId) : await client.deleteSession(sessionId);
        checkedRpc(res, `session.${action}`);
        return { ok: true, sessionId, action, status: res.status };
      });
    case 'fs':
      return withClient(async (client) => {
        if (action === 'list') {
          const res = checkedRpc(pos[0] === undefined ? await client.fsList() : await client.fsList(pos[0]), 'fs.list');
          return { ok: true, path: pos[0] ?? '/', result: rpcPayload(res) };
        }
        if (action === 'stat') return { ok: true, path: pos[0], result: rpcPayload(checkedRpc(await client.fsStat(pos[0]), 'fs.stat')) };
        if (action === 'upload') return operations.uploadFileVerified(client, pos[0], pos[1]);
        if (action === 'download') {
          return operations.downloadFileVerified(client, pos[0], pos[1], o.sha256 ? { expectedSha256: o.sha256.toLowerCase() } : {});
        }
        const res = checkedRpc(await client.fsDelete(pos[0], { recursive: Boolean(o.recursive) }), 'fs.delete');
        return { ok: true, path: pos[0], recursive: Boolean(o.recursive), status: res.status };
      });
    case 'chat':
      if (action === 'history') {
        return withClient(async (client) => ({
          ok: true, sessionId: pos[0], history: rpcPayload(checkedRpc(await client.chatHistory(pos[0]), 'chat.history')),
        }));
      }
      {
        const text = o.file ? await readFile(o.file, 'utf8') : o.text;
        if (!text.trim()) throw new CliUsageError('chat send prompt is empty');
        return withClient(async (client) => {
          const res = await client.sendAndWait({
            sessionId: o.session, text, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
          });
          return { ok: true, sessionId: res?.sessionId ?? o.session, messageId: res?.messageId ?? null, source: res?.source ?? null, reply: replyText(res) };
        });
      }
    case 'job': {
      const jobOptions = {
        imagePath: o.image,
        product: o.product,
        ...(o.title ? { title: o.title } : {}),
        ...(o.remoteDir ? { remoteDir: o.remoteDir } : {}),
        ...(o.outDir ? { outDir: o.outDir } : {}),
        ...(o.duration ? { durationSec: o.duration } : {}),
        ...(o.session ? { sessionId: o.session } : {}),
        ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
        dryRun: Boolean(o.dryRun),
      };
      if (jobOptions.dryRun) return operations.runProductVideoJob(null, jobOptions);
      return withClient((client) => operations.runProductVideoJob(client, jobOptions));
    }
    default:
      throw new CliUsageError(`Unknown command "${command}"`);
  }
}

function formatHuman(parsed, result) {
  const key = parsed.action ? `${parsed.command} ${parsed.action}` : parsed.command;
  switch (key) {
    case 'doctor':
      return [
        `doctor ok · vm ${result.vmId ?? '?'}${result.vmType ? ` (${result.vmType})` : ''}`,
        `  mint ${result.mintMs ?? 'n/a'} ms · handshake ${result.handshakeMs ?? 'n/a'} ms · sessions ${result.sessionCount}`,
        `  probe ${result.probeBytes} B sha256 ${result.probeSha256}`,
        `  write ${result.writeMs} ms · read ${result.readMs} ms · delete HTTP ${result.deleteStatus}`,
      ].join('\n');
    case 'install-skill':
      return [`installed skill to ${result.remoteDir}`,
        ...result.files.map((f) => `  ${f.name}  ${f.bytes} B  sha256 ${f.sha256}  verified`)].join('\n');
    case 'fs upload':
      return `uploaded ${result.localPath} -> ${result.remotePath} (${result.bytes} B, sha256 ${result.sha256}, ${result.writeMs} ms)`;
    case 'fs download':
      return `downloaded ${result.remotePath} -> ${result.localPath} (${result.bytes} B, sha256 ${result.sha256}, ${result.downloadMs} ms)`;
    case 'sessions start':
      return `session ${result.sessionId} started`;
    case 'chat send':
      return result.reply || '(empty reply)';
    case 'job run':
      if (result.dryRun) {
        return [`dry run · ${result.product} -> ${result.remoteDir} (local ${result.outDir})`,
          ...result.steps.map((s) => `  ${s.step}${s.prompt ? `: ${s.prompt}` : ''}`)].join('\n');
      }
      return [`job ok · session ${result.sessionId}`,
        `  final ${result.final.localPath} (${result.final.bytes} B, sha256 ${result.finalSha256})`,
        `  manifest ${result.manifest.localPath}`,
        `  total ${result.totalMs} ms`].join('\n');
    default:
      return JSON.stringify(result, null, 2);
  }
}

export async function runCli(argv, {
  connectionManager, operations = defaultOperations, stdout = process.stdout, stderr = process.stderr, redact = (v) => v,
} = {}) {
  const safe = (value) => scrubDeep(redact(value));
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    const wantsJson = argv.includes('--json');
    const message = safe(error.message);
    if (wantsJson) stdout.write(`${JSON.stringify({ ok: false, error: message, usage: true })}\n`);
    else stderr.write(`error: ${message}\n\n${USAGE}`);
    return 1;
  }
  if (parsed.command === 'help') {
    if (parsed.json) stdout.write(`${JSON.stringify({ ok: true, usage: USAGE })}\n`);
    else stdout.write(USAGE);
    return 0;
  }
  if (parsed.command === 'credentials-script') {
    // The snippet contains no secrets; it prints them only inside the user's own browser console.
    const script = browserConsoleSnippet();
    if (parsed.json) stdout.write(`${JSON.stringify({ ok: true, script })}\n`);
    else stdout.write(`${script}\n`);
    return 0;
  }
  try {
    const result = safe(await execute(parsed, { connectionManager, operations }));
    stdout.write(`${parsed.json ? JSON.stringify(result, null, 2) : formatHuman(parsed, result)}\n`);
    return 0;
  } catch (error) {
    const message = safe(error?.message ?? String(error));
    if (parsed.json) {
      const payload = { ok: false, error: message };
      if (error?.jobReport) payload.jobReport = safe({ ...error.jobReport, state: undefined });
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stderr.write(`error: ${message}\n`);
    }
    return 1;
  }
}
