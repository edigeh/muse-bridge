import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { McpServer, MCP_TOOLS, MCP_PROTOCOL_VERSION } from '../src/mcp.mjs';

const SECRET_TOKEN = 'tok_SUPER_SECRET_123';
const SECRET_NOTARY = 'notary_SUPER_SECRET_456';

function makeHarness({ failWith = null } = {}) {
  const calls = [];
  const client = {
    listSessions: async () => (calls.push(['listSessions']), { status: 200, json: { sessions: [{ id: 's1' }] } }),
    startSession: async (id) => (calls.push(['startSession', id]), { status: 200, sessionId: id ?? 'generated-id' }),
    fsList: async (path) => (calls.push(['fsList', path]), { status: 200, json: { entries: [{ name: 'workspace' }] }, body: Buffer.from('xyz') }),
    fsStat: async (path) => (calls.push(['fsStat', path]), { status: 200, json: { size: 3 } }),
    sendAndWait: async (opts) => (calls.push(['sendAndWait', opts]), { messageId: 'm1', reply: { display_text: 'ok' } }),
    chatHistory: async (id) => (calls.push(['chatHistory', id]), { status: 200, json: { chat_events: [] } }),
  };
  const meta = { vmId: 'vm-1', vmType: 'std', mintMs: 5, handshakeMs: 7 };
  const connectionManager = {
    withClient: async (fn) => {
      calls.push(['withClient']);
      if (failWith) throw failWith;
      return fn(client, meta);
    },
  };
  const operations = {
    runDoctor: async ({ connectionManager: cm }) => {
      calls.push(['runDoctor', cm === connectionManager]);
      return { ok: true, vmId: 'vm-1', sessionCount: 1, probeBytes: 64, auth_token: SECRET_TOKEN };
    },
    uploadFileVerified: async (c, localPath, remotePath) => (calls.push(['upload', c === client, localPath, remotePath]), { ok: true, localPath, remotePath, bytes: 3, sha256: 'ab' }),
    downloadFileVerified: async (c, remotePath, localPath, opts) => (calls.push(['download', c === client, remotePath, localPath, opts]), { ok: true, remotePath, localPath, bytes: 3, sha256: 'ab' }),
    installProductVideoSkill: async (c, opts) => (calls.push(['install', c === client, opts]), { ok: true, remoteDir: opts.remoteDir ?? 'workspace/custom-skills/product-video', files: [] }),
    runProductVideoJob: async (c, opts) => (calls.push(['job', c === client, opts]), { ok: true, dryRun: opts.dryRun, steps: ['connect'] }),
  };
  // Identity redactor proves the server's own baseline redaction holds even with a weak injected one.
  const server = new McpServer({ connectionManager, operations, redactSecrets: (v) => v, localSkillDir: '/tmp/skill' });
  return { server, calls, client };
}

const call = (server, name, args, id = 1) =>
  server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('initialize returns protocol version, tools capability and serverInfo', async () => {
  const { server } = makeHarness();
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  assert.deepEqual(res, {
    jsonrpc: '2.0',
    id: 0,
    result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'muse-bridge', version: '1.0.0' } },
  });
  assert.equal(MCP_PROTOCOL_VERSION, '2024-11-05');
});

test('notifications return null; ping returns {}', async () => {
  const { server } = makeHarness();
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'something/else', params: {} }), null);
  assert.deepEqual(await server.handleMessage({ jsonrpc: '2.0', id: 'p', method: 'ping' }), { jsonrpc: '2.0', id: 'p', result: {} });
});

test('tools/list exposes all 11 tools with exact schemas', async () => {
  const { server } = makeHarness();
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tools = res.result.tools;
  assert.equal(tools.length, 11);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema]));
  const expected = {
    muse_doctor: [{}, []],
    muse_sessions_list: [{}, []],
    muse_session_start: [{ session_id: 'string' }, []],
    muse_fs_list: [{ path: 'string' }, []],
    muse_fs_stat: [{ path: 'string' }, ['path']],
    muse_fs_upload: [{ local_path: 'string', remote_path: 'string' }, ['local_path', 'remote_path']],
    muse_fs_download: [{ remote_path: 'string', local_path: 'string', expected_sha256: 'string' }, ['remote_path', 'local_path']],
    muse_chat_send: [{ session_id: 'string', text: 'string', timeout_ms: 'number' }, ['session_id', 'text']],
    muse_chat_history: [{ session_id: 'string' }, ['session_id']],
    muse_install_skill: [{ remote_dir: 'string' }, []],
    muse_job_run: [{ image_path: 'string', product: 'string', title: 'string', remote_dir: 'string', out_dir: 'string', duration_sec: 'number', session_id: 'string', dry_run: 'boolean' }, ['image_path', 'product']],
  };
  assert.deepEqual(Object.keys(byName).sort(), Object.keys(expected).sort());
  for (const [name, [props, required]] of Object.entries(expected)) {
    const s = byName[name];
    assert.equal(s.type, 'object', name);
    assert.deepEqual(Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, v.type])), props, name);
    assert.deepEqual(s.required ?? [], required, name);
  }
  assert.equal(tools, MCP_TOOLS);
});

test('tools/call muse_doctor uses operations.runDoctor with the connection manager and redacts output', async () => {
  const { server, calls } = makeHarness();
  const res = await call(server, 'muse_doctor', {});
  assert.deepEqual(calls[0], ['runDoctor', true]);
  assert.equal(res.result.isError, undefined);
  assert.equal(res.result.structuredContent.ok, true);
  assert.equal(res.result.structuredContent.auth_token, '[REDACTED]');
  assert.ok(!res.result.content[0].text.includes(SECRET_TOKEN));
  assert.deepEqual(JSON.parse(res.result.content[0].text), res.result.structuredContent);
});

test('tools/call client-backed tools route through withClient', async () => {
  const { server, calls } = makeHarness();

  let res = await call(server, 'muse_fs_list', {});
  assert.deepEqual(calls.at(-1), ['fsList', '/']);
  assert.deepEqual(res.result.structuredContent.json, { entries: [{ name: 'workspace' }] });
  assert.deepEqual(res.result.structuredContent.body, { type: 'bytes', length: 3 });

  await call(server, 'muse_fs_list', { path: '/workspace' });
  assert.deepEqual(calls.at(-1), ['fsList', '/workspace']);

  res = await call(server, 'muse_session_start', {});
  assert.deepEqual(calls.at(-1), ['startSession', undefined]);
  assert.equal(res.result.structuredContent.sessionId, 'generated-id');
  await call(server, 'muse_session_start', { session_id: 'abc' });
  assert.deepEqual(calls.at(-1), ['startSession', 'abc']);

  await call(server, 'muse_sessions_list', {});
  assert.deepEqual(calls.at(-1), ['listSessions']);

  await call(server, 'muse_fs_stat', { path: 'workspace/a.png' });
  assert.deepEqual(calls.at(-1), ['fsStat', 'workspace/a.png']);

  res = await call(server, 'muse_fs_upload', { local_path: '/l/a.png', remote_path: 'workspace/a.png' });
  assert.deepEqual(calls.at(-1), ['upload', true, '/l/a.png', 'workspace/a.png']);
  assert.equal(res.result.structuredContent.ok, true);

  await call(server, 'muse_fs_download', { remote_path: 'workspace/a.mp4', local_path: '/l/a.mp4', expected_sha256: 'ff' });
  assert.deepEqual(calls.at(-1), ['download', true, 'workspace/a.mp4', '/l/a.mp4', { expectedSha256: 'ff' }]);

  res = await call(server, 'muse_chat_send', { session_id: 's1', text: 'hi', timeout_ms: 5000 });
  assert.deepEqual(calls.at(-1), ['sendAndWait', { sessionId: 's1', text: 'hi', timeoutMs: 5000 }]);
  assert.equal(res.result.structuredContent.reply.display_text, 'ok');

  await call(server, 'muse_chat_history', { session_id: 's1' });
  assert.deepEqual(calls.at(-1), ['chatHistory', 's1']);

  await call(server, 'muse_install_skill', {});
  assert.deepEqual(calls.at(-1), ['install', true, { localSkillDir: '/tmp/skill', remoteDir: undefined }]);
  await call(server, 'muse_install_skill', { remote_dir: 'workspace/x' });
  assert.deepEqual(calls.at(-1), ['install', true, { localSkillDir: '/tmp/skill', remoteDir: 'workspace/x' }]);

  res = await call(server, 'muse_job_run', { image_path: '/l/p.png', product: 'Serum', title: 'Glow', duration_sec: 6 });
  assert.deepEqual(calls.at(-1), ['job', true, {
    imagePath: '/l/p.png', product: 'Serum', title: 'Glow', remoteDir: undefined, outDir: undefined,
    durationSec: 6, sessionId: undefined, dryRun: false,
  }]);
  assert.equal(res.result.structuredContent.dryRun, false);

  res = await call(server, 'muse_job_run', { image_path: '/l/p.png', product: 'Serum', title: 'Glow', duration_sec: 6, dry_run: true });
  assert.deepEqual(calls.at(-1), ['job', false, {
    imagePath: '/l/p.png', product: 'Serum', title: 'Glow', remoteDir: undefined, outDir: undefined,
    durationSec: 6, sessionId: undefined, dryRun: true,
  }]);
  assert.equal(res.result.structuredContent.dryRun, true);

  assert.equal(calls.filter(([c]) => c === 'withClient').length, 13);
});

test('unknown method returns -32601; malformed envelope returns -32600', async () => {
  const { server } = makeHarness();
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 9, method: 'resources/list' });
  assert.equal(res.error.code, -32601);
  assert.equal(res.id, 9);
  assert.equal((await server.handleMessage({ id: 1, method: 'ping' })).error.code, -32600);
  assert.equal((await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 7 })).error.code, -32600);
  assert.equal((await server.handleMessage('nope')).error.code, -32600);
  assert.equal((await server.handleMessage({ jsonrpc: '2.0', id: {}, method: 'ping' })).error.code, -32600);
});

test('unknown tool and invalid arguments return -32602', async () => {
  const { server, calls } = makeHarness();
  assert.equal((await call(server, 'muse_nope', {})).error.code, -32602);
  const missing = await call(server, 'muse_fs_stat', {});
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /path/);
  assert.equal((await call(server, 'muse_job_run', { image_path: '/x.png' })).error.code, -32602);
  assert.equal((await call(server, 'muse_chat_send', { session_id: 's', text: 1 })).error.code, -32602);
  assert.equal((await call(server, 'muse_fs_list', { bogus: 1 })).error.code, -32602);
  assert.equal(calls.length, 0, 'no operation runs for invalid calls');
});

test('tool errors become isError results with auth_token/notary_token redacted', async () => {
  const err = new Error(
    `connect failed wss://hatch.metaaivm.com/v1/noise?auth_token=${SECRET_TOKEN}&notary_token=${SECRET_NOTARY} ` +
    `Authorization: Bearer ${SECRET_TOKEN} {"notary_token":"${SECRET_NOTARY}"} cookie=${SECRET_TOKEN}`,
  );
  const { server } = makeHarness({ failWith: err });
  const res = await call(server, 'muse_fs_list', { path: '/' });
  assert.equal(res.result.isError, true);
  const text = res.result.content[0].text;
  assert.match(text, /connect failed/);
  assert.match(text, /\[REDACTED\]/);
  assert.ok(!text.includes(SECRET_TOKEN), text);
  assert.ok(!text.includes(SECRET_NOTARY), text);
  assert.equal(res.result.structuredContent, undefined);
});

test('injected redactSecrets is applied to results', async () => {
  const { server } = makeHarness();
  server.redactSecretsFn = (v) => JSON.parse(JSON.stringify(v).replaceAll('vm-1', 'vm-*'));
  const res = await call(server, 'muse_doctor', {});
  assert.equal(res.result.structuredContent.vmId, 'vm-*');
});

async function runStdio(server, chunks) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (d) => { out += d; });
  stderr.on('data', (d) => { err += d; });
  const session = server.attachStdio(stdin, stdout, stderr);
  for (const chunk of chunks) stdin.write(chunk);
  stdin.end();
  await session.done;
  return { out, err };
}

function frame(obj) {
  const body = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

test('stdio: newline JSON + Content-Length framing, parse errors, all replies flushed before done', async () => {
  const { server } = makeHarness();
  // Slow tool proves done waits for in-flight work after stdin EOF.
  const origList = server.connectionManager.withClient;
  server.connectionManager.withClient = async (fn) => {
    await new Promise((r) => setTimeout(r, 50));
    return origList(fn);
  };
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const chunks = [
    init.slice(0, 10), `${init.slice(10)}\n`,
    `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).slice(0, 7),
    frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).slice(7),
    '{not json}\n',
    frame({ jsonrpc: '2.0', id: 'ünï', method: 'ping' }),
    '\r\n',
    // final message lacks a trailing newline and is slow; must still be answered
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'muse_fs_list', arguments: { path: '/' } } }),
  ];
  const { out, err } = await runStdio(server, chunks);
  assert.ok(out.endsWith('\n'));
  const lines = out.split('\n').filter(Boolean);
  const msgs = lines.map((l) => JSON.parse(l));
  for (const m of msgs) {
    assert.equal(m.jsonrpc, '2.0');
    assert.ok('result' in m || 'error' in m);
  }
  assert.equal(msgs.length, 5, out);
  const byId = new Map(msgs.map((m) => [m.id, m]));
  assert.equal(byId.get(1).result.protocolVersion, '2024-11-05');
  assert.equal(byId.get(2).result.tools.length, 11);
  assert.deepEqual(byId.get('ünï').result, {});
  assert.equal(byId.get(3).result.structuredContent.status, 200);
  assert.equal(byId.get(null).error.code, -32700);
  assert.equal(err, '');
});

test('stdio: close() stops reading and resolves done after flushing', async () => {
  const { server } = makeHarness();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (d) => { out += d; });
  const session = server.attachStdio(stdin, stdout, new PassThrough());
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await new Promise((r) => setImmediate(r));
  await session.close();
  await session.done;
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(out.split('\n').filter(Boolean).map((l) => JSON.parse(l).id), [1]);
});
