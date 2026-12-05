import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  webcrypto,
} from 'node:crypto';

import { CipherState, NoiseInitiator, buildHandshakePayload } from '../src/noise.mjs';
import {
  FrameReassembler,
  MAX_CHUNKS,
  MAX_CHUNK_BYTES,
  MAX_PENDING_ASSEMBLIES,
  SERVICES,
  decode,
  encode,
  fragmentServiceRequest,
} from '../src/protobuf.mjs';
import {
  MISSING_CREDENTIALS_MESSAGE,
  browserConsoleSnippet,
  browserCredentialExpression,
  credentialsFromCommand,
  redactSecrets,
  resolveCredentials,
  sanitizeUrl,
} from '../src/auth.mjs';
import { createReplyTracker, normalizeChatRow } from '../src/reply_matcher.mjs';
import { ConnectionManager, DEFAULT_APP_ID, GATEWAY_HOST, GATEWAY_PATH, MuseRpcClient } from '../src/rpc.mjs';

const PROTOCOL = 'Noise_XX_25519_AESGCM_SHA256';
const EMPTY = Buffer.alloc(0);
const cat = (...parts) => Buffer.concat(parts);
// Fixed X25519 keys are public test fixtures, not credentials.
const fixedKey = (n) => createPrivateKey({
  key: cat(Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.alloc(32, n)),
  format: 'der',
  type: 'pkcs8',
});
const rawPub = (key) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
const importPub = (bytes) => createPublicKey({ key: cat(Buffer.from('302a300506032b656e032100', 'hex'), bytes), format: 'der', type: 'spki' });

describe('protobuf wire', () => {
  const fixtures = [
    ['unary', { stream_id: 1n, request: { verb: 'GET', path: '/x', end_body: true } }, '0801120b0a0347455412022f782801'],
    ['stream start', { stream_id: 2n, request: { verb: 'POST' } }, '080212060a04504f5354'],
    ['download', { stream_id: 2n, response: { status: 200, body: Buffer.from([0, 255]), end_body: true } }, '08021a0908c8011a0200ff2001'],
    ['upload data', { stream_id: 3n, body_chunk: { data: Buffer.from([0, 128]) } }, '080322040a020080'],
    ['upload end', { stream_id: 3n, body_chunk: { end_body: true } }, '080322021001'],
    ['reset', { stream_id: 3n, reset: { code: 1 } }, '08032a020801'],
  ];

  for (const [name, object, hex] of fixtures) {
    test(`ServiceFrame fixture: ${name}`, () => {
      assert.equal(encode('ServiceFrame', object).toString('hex'), hex);
      assert.deepEqual(decode('ServiceFrame', Buffer.from(hex, 'hex')), object);
    });
  }

  test('rejects truncated frames and wrong wire types', () => {
    assert.throws(() => decode('ServiceFrame', Buffer.from([0x12, 4, 0])), /Truncated/);
    assert.throws(() => decode('ServiceFrame', Buffer.from([0x08, 0x80])), /varint/);
    assert.throws(() => decode('ServiceFrame', Buffer.from([0x0a, 0x00])), /wire type/);
  });

  test('ServiceFrame enforces its oneof', () => {
    assert.throws(() => encode('ServiceFrame', { stream_id: 1n, reset: { code: 1 }, body_chunk: { end_body: true } }), /oneof/);
    // On decode the last variant wins, as in protobuf.
    const twoVariants = Buffer.from('080122021001' + '2a020801', 'hex');
    assert.deepEqual(decode('ServiceFrame', twoVariants), { stream_id: 1n, reset: { code: 1 } });
  });

  test('NoiseTransportFrame encodes explicit zeros; other messages omit them', () => {
    const hex = encode('NoiseTransportFrame', { chunk_id: 0n, chunk_index: 0, total_chunks: 1, payload: EMPTY }).toString('hex');
    assert.equal(hex, '08001000180122' + '00');
    assert.equal(encode('ApplicationResponse', { status: 0, body: EMPTY, end_body: false }).length, 0);
    assert.deepEqual(decode('NoiseTransportFrame', Buffer.from('08ffffffffffffffffff01', 'hex')), { chunk_id: -1n });
  });

  test('int32 status and negative int64 use two\'s-complement varints', () => {
    const bytes = encode('ServiceFrame', { stream_id: -2n, response: { status: -1 } });
    assert.equal(bytes.toString('hex'), '08feffffffffffffffff01' + '1a0b08ffffffffffffffffff01');
    assert.deepEqual(decode('ServiceFrame', bytes), { stream_id: -2n, response: { status: -1 } });
  });

  test('fragments a large service request and reassembles it', () => {
    const frame = encode('ServiceFrame', {
      stream_id: 9n,
      request: { verb: 'POST', path: '/fs/write', body: Buffer.alloc(MAX_CHUNK_BYTES * 2 + 10, 7), end_body: true },
    });
    const parts = fragmentServiceRequest('daemon', frame);
    assert.equal(parts.length, 3);
    const decoded = parts.map((p) => decode('NoiseTransportFrame', p));
    assert.deepEqual(decoded.map((d) => d.chunk_index), [0, 1, 2]);
    assert.ok(decoded.every((d) => d.total_chunks === 3 && d.chunk_id === decoded[0].chunk_id));
    assert.ok(decoded.every((d) => d.payload.length <= MAX_CHUNK_BYTES));

    const reassembler = new FrameReassembler();
    assert.equal(reassembler.push(parts[2]), null);
    assert.equal(reassembler.push(parts[0]), null);
    assert.equal(reassembler.push(parts[0]), null, 'duplicates are ignored');
    const whole = reassembler.push(parts[1]);
    const request = decode('ServiceRequest', whole);
    assert.equal(request.service ?? 0, SERVICES.daemon);
    assert.deepEqual(request.payload, frame);
    assert.equal(reassembler.pendingCount, 0);

    const single = fragmentServiceRequest(SERVICES.yolk, encode('ServiceFrame', { stream_id: 1n, reset: { code: 1 } }));
    assert.equal(single.length, 1);
    assert.equal(decode('ServiceRequest', reassembler.push(single[0])).service, 5);
    assert.throws(() => fragmentServiceRequest('nope', EMPTY), /Unknown Hatch service/);
    assert.throws(() => fragmentServiceRequest('daemon', Buffer.alloc(MAX_CHUNK_BYTES * MAX_CHUNKS)), /limit/);
  });

  test('rejects malformed chunk metadata', () => {
    const r = new FrameReassembler();
    const frame = (o) => encode('NoiseTransportFrame', { chunk_id: 1n, payload: Buffer.from('x'), ...o });
    assert.throws(() => r.push(frame({ chunk_index: 2, total_chunks: 2 })), /outside/);
    assert.throws(() => r.push(frame({ chunk_index: 0, total_chunks: MAX_CHUNKS + 1 })), /total_chunks/);
    r.push(frame({ chunk_index: 0, total_chunks: 2 }));
    assert.throws(() => r.push(frame({ chunk_index: 1, total_chunks: 3 })), /changed total_chunks/);
  });

  test('evicts the least recently used pending assembly past the limit', () => {
    const r = new FrameReassembler();
    const part = (id, index) => encode('NoiseTransportFrame', {
      chunk_id: BigInt(id), chunk_index: index, total_chunks: 2, payload: Buffer.from(`${id}:${index};`),
    });
    for (let id = 1; id <= MAX_PENDING_ASSEMBLIES; id++) r.push(part(id, 0));
    assert.equal(r.pendingCount, MAX_PENDING_ASSEMBLIES);
    r.push(part(1, 0)); // touch id 1 so id 2 becomes the oldest
    r.push(part(100, 0));
    assert.equal(r.pendingCount, MAX_PENDING_ASSEMBLIES);
    assert.equal(r.push(part(2, 1)), null, 'id 2 was evicted and restarts');
    assert.equal(r.push(part(1, 1)).toString(), '1:0;1:1;');
  });
});

describe('Noise XX', () => {
  const subtle = webcrypto.subtle;
  const wcHash = async (b) => Buffer.from(await subtle.digest('SHA-256', b));
  const wcMac = async (k, b) => Buffer.from(await subtle.sign('HMAC', await subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), b));
  const wcCrypt = async (key, n, aad, bytes, decrypt = false) => {
    const iv = Buffer.alloc(12);
    iv.writeBigUInt64BE(BigInt(n), 4);
    const op = decrypt ? 'decrypt' : 'encrypt';
    return Buffer.from(await subtle[op]({ name: 'AES-GCM', iv, additionalData: aad }, await subtle.importKey('raw', key, 'AES-GCM', false, [op]), bytes));
  };

  test('three-message handshake matches an independent WebCrypto responder', async () => {
    let ck = Buffer.alloc(32);
    ck.write(PROTOCOL);
    let h = await wcHash(cat(ck, EMPTY));
    let aes;
    let count;
    const mix = async (b) => { h = await wcHash(cat(h, b)); };
    const derive = async (b) => {
      const prk = await wcMac(ck, b);
      const a = await wcMac(prk, Buffer.of(1));
      return [a, await wcMac(prk, cat(a, Buffer.of(2)))];
    };
    const rekey = async (local, remote) => {
      [ck, aes] = await derive(diffieHellman({ privateKey: local, publicKey: createPublicKey(remote) }));
      count = 0;
    };
    const field = async (b, decrypt = false) => {
      const out = await wcCrypt(aes, count++, h, b, decrypt);
      await mix(decrypt ? b : out);
      return out;
    };

    const ei = fixedKey(1); const si = fixedKey(2); const er = fixedKey(3); const sr = fixedKey(4);
    const client = new NoiseInitiator(ei, si);
    const hello = buildHandshakePayload();
    assert.equal(hello.length, 34);
    assert.deepEqual(hello.subarray(0, 2), Buffer.from([0x0a, 32]));

    const m1 = client.first(hello);
    assert.deepEqual(m1, cat(rawPub(ei), hello));
    await mix(rawPub(ei));
    await mix(hello);

    await mix(rawPub(er));
    await rekey(er, ei);
    const sealedStatic = await field(rawPub(sr));
    await rekey(sr, ei);
    const challenge = Buffer.from('fixture challenge');
    const m2 = cat(rawPub(er), sealedStatic, await field(challenge));
    assert.deepEqual(client.second(m2), challenge);

    const finish = Buffer.from('fixture finish');
    const m3 = client.third(finish);
    assert.deepEqual(await field(m3.subarray(0, 48), true), rawPub(si));
    await rekey(er, si);
    assert.deepEqual(await field(m3.subarray(48), true), finish);

    const [tx, rx] = await derive(EMPTY);
    const transport = client.split();
    const sent = [];
    for (let n = 0; n < 2; n++) {
      const data = Buffer.from('same bytes');
      const sealed = transport.send(data);
      sent.push(sealed);
      assert.deepEqual(sealed, await wcCrypt(tx, n, EMPTY, data), `send nonce ${n}`);
      assert.deepEqual(transport.receive(await wcCrypt(rx, n, EMPTY, data)), data, `receive nonce ${n}`);
    }
    assert.notDeepEqual(sent[0], sent[1], 'nonce increments per message');

    assert.throws(() => transport.receive(Buffer.alloc(32)));
    const late = await wcCrypt(rx, 3, EMPTY, Buffer.from('late'));
    assert.throws(() => transport.receive(late), /dead/);
    assert.throws(() => client.first(), /out of order/);
  });

  test('rejects a tampered message 2 and keeps phases ordered', () => {
    const client = new NoiseInitiator(fixedKey(5), fixedKey(6));
    assert.throws(() => client.third(), /out of order/);
    client.first();
    assert.throws(() => client.second(Buffer.alloc(40)), /too short/);
  });

  test('CipherState uses big-endian counter nonces and poisons on auth failure', () => {
    const key = Buffer.alloc(32, 9);
    const a = new CipherState(key);
    const b = new CipherState(key);
    const c0 = a.encrypt(EMPTY, Buffer.from('x'));
    const c1 = a.encrypt(EMPTY, Buffer.from('x'));
    assert.equal(c0.length, 17);
    assert.notDeepEqual(c0, c1);
    assert.deepEqual(b.decrypt(EMPTY, c0), Buffer.from('x'));
    const tampered = Buffer.from(c1);
    tampered[0] ^= 1;
    assert.throws(() => b.decrypt(EMPTY, tampered));
    assert.throws(() => b.decrypt(EMPTY, c1), /dead/);
    assert.throws(() => new CipherState(Buffer.alloc(16)), /32 bytes/);
  });
});

describe('auth', () => {
  test('redactSecrets masks secret keys, query params, bearer and JWT values', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    const input = {
      vmId: 'vm-1',
      token: 'tok-1',
      nested: { Cookie: 'c=1', notary_token: 'n', list: [{ authorization: 'Bearer zzz' }] },
      url: 'wss://h/v1/noise?vm_id=1&auth_token=AAA&notary_token=BBB&app_id=hatch-web',
      note: `Bearer abc.def and ${jwt}`,
      error: new Error('failed auth_token=CCC'),
    };
    input.self = input;
    const out = redactSecrets(input);
    const text = JSON.stringify(out);
    for (const secret of ['tok-1', 'c=1', 'zzz', 'AAA', 'BBB', 'CCC', 'abc.def', jwt]) assert.ok(!text.includes(secret), secret);
    assert.equal(out.vmId, 'vm-1');
    assert.equal(out.token, '[REDACTED]');
    assert.equal(out.self, '[Circular]');
    assert.ok(out.url.includes('vm_id=1') && out.url.includes('app_id=hatch-web'));
    assert.equal(redactSecrets('plain'), 'plain');
  });

  test('sanitizeUrl replaces only token query values', () => {
    assert.equal(
      sanitizeUrl('wss://hatch.metaaivm.com/v1/noise?vm_id=v&auth_token=a.b-c&notary_token=n&app_id=x'),
      'wss://hatch.metaaivm.com/v1/noise?vm_id=v&auth_token=[REDACTED]&notary_token=[REDACTED]&app_id=x',
    );
  });

  test('resolveCredentials prefers explicit, then env, then command, then a custom minter', async () => {
    const calls = [];
    const mintFn = async (opts) => { calls.push(opts); return { vmId: 'minted', token: 't' }; };
    const env = { MUSE_VM_ID: 'env-vm', MUSE_AUTH_TOKEN: 'env-tok', MUSE_NOTARY_TOKEN: 'env-not', MUSE_APP_ID: 'app-x' };

    const explicit = await resolveCredentials({ credentials: { vmId: 'x-vm', token: 'x-tok' }, env, mintFn });
    assert.equal(explicit.vmId, 'x-vm');
    assert.equal(explicit.token, 'x-tok');
    assert.equal(explicit.appId, DEFAULT_APP_ID);
    assert.ok(!JSON.stringify(explicit).includes('x-tok'), 'token is not enumerable');

    const fromEnv = await resolveCredentials({ env, mintFn });
    assert.deepEqual([fromEnv.vmId, fromEnv.token, fromEnv.notaryToken, fromEnv.appId], ['env-vm', 'env-tok', 'env-not', 'app-x']);
    assert.ok(!JSON.stringify(fromEnv).includes('env-tok'));

    const commands = [];
    const commandFn = async (cmd) => { commands.push(cmd); return { vmId: 'cmd-vm', token: 'cmd-tok' }; };
    const fromCommand = await resolveCredentials({ env: { MUSE_VM_ID: 'only-id', MUSE_CREDENTIALS_COMMAND: 'get-creds' }, commandFn, mintFn });
    assert.equal(fromCommand.vmId, 'cmd-vm');
    assert.deepEqual(commands, ['get-creds']);

    const partialEnv = await resolveCredentials({ env: { MUSE_VM_ID: 'only-id' }, wakeIfNeeded: false, mintFn });
    assert.equal(partialEnv.vmId, 'minted');
    assert.deepEqual(calls, [{ wakeIfNeeded: false }]);
    await assert.rejects(resolveCredentials({ credentials: { vmId: 'x' }, mintFn }), /vmId and token/);
  });

  test('resolveCredentials without any source explains every option and needs no browser', async () => {
    await assert.rejects(resolveCredentials({ env: {} }), (error) => {
      assert.equal(error.message, MISSING_CREDENTIALS_MESSAGE);
      for (const name of ['MUSE_VM_ID', 'MUSE_AUTH_TOKEN', 'MUSE_CREDENTIALS_COMMAND', 'credentials-script']) {
        assert.ok(error.message.includes(name), name);
      }
      return true;
    });
  });

  const FAKE_TOKEN = 'fake-token-for-tests'; // gitleaks:allow

  test('credentialsFromCommand parses camelCase or snake_case JSON and hides tokens', async () => {
    const seen = [];
    const execFn = async (command, options) => {
      seen.push({ command, options });
      return { stdout: JSON.stringify({ vm_id: 'vm-1', vm_name: 'vm one', auth_token: FAKE_TOKEN, notary_token: 'fake-notary', endpoint_url: 'wss://vm-1.metaaivm.com/' }) };
    };
    const creds = await credentialsFromCommand('print-creds', { execFn, timeoutMs: 1234 });
    assert.equal(seen[0].command, 'print-creds');
    assert.equal(seen[0].options.timeout, 1234);
    assert.deepEqual(
      [creds.vmId, creds.vmName, creds.endpointUrl, creds.appId, creds.token, creds.notaryToken],
      ['vm-1', 'vm one', 'wss://vm-1.metaaivm.com/', 'hatch-web', FAKE_TOKEN, 'fake-notary'],
    );
    assert.ok(!JSON.stringify(creds).includes(FAKE_TOKEN));
  });

  test('credentialsFromCommand runs a real shell command', async () => {
    const json = JSON.stringify({ vmId: 'vm-real', token: FAKE_TOKEN });
    const creds = await credentialsFromCommand(`node -e "process.stdout.write(process.argv[1])" '${json}'`);
    assert.equal(creds.vmId, 'vm-real');
    assert.equal(creds.token, FAKE_TOKEN);
  });

  test('credentialsFromCommand failures never echo command output', async () => {
    const failures = [
      async () => { const e = new Error(`Command failed ${FAKE_TOKEN}`); e.stdout = FAKE_TOKEN; e.stderr = FAKE_TOKEN; e.code = 3; throw e; },
      async () => ({ stdout: `not json ${FAKE_TOKEN}` }),
      async () => ({ stdout: JSON.stringify({ vmId: 'v' }) }),
    ];
    for (const execFn of failures) {
      await assert.rejects(credentialsFromCommand('x', { execFn }), (error) => {
        assert.match(error.message, /MUSE_CREDENTIALS_COMMAND/);
        assert.ok(!error.message.includes(FAKE_TOKEN), error.message);
        return true;
      });
    }
  });

  test('browser credential script calls the muse.ai session and token endpoints', () => {
    const expr = browserCredentialExpression();
    for (const path of ['/api/session', '/api/hatch/vm/wake', '/api/hatch/token', '/api/hatch/noise-notary-token']) {
      assert.ok(expr.includes(`'${path}'`), path);
    }
    assert.ok(expr.includes('true && sess.vm_state'));
    assert.ok(browserCredentialExpression({ wakeIfNeeded: false }).includes('false && sess.vm_state'));
    const snippet = browserConsoleSnippet();
    assert.ok(snippet.includes('export MUSE_VM_ID=') && snippet.includes('export MUSE_AUTH_TOKEN='));
    assert.doesNotThrow(() => new Function(`return ${expr}`), 'expression parses');
    assert.doesNotThrow(() => new Function(snippet), 'snippet parses');
  });
});

describe('reply matcher', () => {
  const S = 'side-1';
  const user = (id, seq, extra = {}) => ({ session_id: S, role: 'user', message_id: id, seq, ...extra });
  const assistant = (seq, extra = {}) => ({ session_id: S, role: 'assistant', seq, display_text: `reply ${seq}`, ...extra });

  test('normalizeChatRow lifts payload fields', () => {
    const row = normalizeChatRow({ seq: 1, event: 'message.assistant', payload: { role: 'assistant', display_text: 'x' } });
    assert.equal(row.role, 'assistant');
    assert.equal(row.event_name, 'message.assistant');
    assert.equal(row.display_text, 'x');
  });

  test('matches explicit reply_to_message_id and parent_message_id', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
    assert.equal(t.observeRow(assistant(1, { reply_to_message_id: 'other' })), null);
    const r = t.observeRow({ role: 'assistant', reply_to_message_id: 'm1', display_text: 'hi' }, 'subscribe');
    assert.equal(r.linked, true);
    assert.equal(r.source, 'subscribe');
    assert.equal(r.message.display_text, 'hi');
    assert.equal(createReplyTracker({ sessionId: S, messageId: 'm1' }).observeRow(assistant(1, { parent_message_id: 'm1' })).linked, true);
  });

  test('empty reply_to_message_id falls back to seq order after the user row', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
    const r = t.scanHistory([
      assistant(4, { reply_to_message_id: '', parent_message_id: '' }),
      assistant(2),
      user('m1', 3),
      assistant(5, { reply_to_message_id: '' }),
    ]);
    assert.equal(r.message.seq, 4);
    assert.equal(r.linked, false);
    assert.equal(r.source, 'history');
  });

  test('stops at the next user turn', () => {
    const beyond = createReplyTracker({ sessionId: S, messageId: 'm1' });
    assert.equal(beyond.scanHistory([user('m1', 3), user('m2', 5), assistant(6)]), null);
    const inside = createReplyTracker({ sessionId: S, messageId: 'm1' });
    assert.equal(inside.scanHistory([user('m1', 3), assistant(4), user('m2', 5), assistant(6)]).message.seq, 4);
  });

  test('uses occurred_at_ms against sentAtMs when no seq is known', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1', sentAtMs: 1000 });
    assert.equal(t.observeRow({ role: 'assistant', occurred_at_ms: 500, display_text: 'old' }), null);
    assert.equal(t.observeRow({ role: 'assistant', occurred_at_ms: 1500, display_text: 'new' }).message.display_text, 'new');
  });

  test('keeps attachment-only rows as a fallback and prefers text', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
    assert.equal(t.scanHistory([user('m1', 1), assistant(2, { display_text: '', attachments: [{ path: 'a.png' }] })]), null);
    assert.equal(t.getFallback().message.seq, 2);
    const withText = t.scanHistory([user('m1', 1), assistant(2, { display_text: '', attachments: [{}] }), assistant(3)]);
    assert.equal(withText.message.seq, 3);
    assert.equal(t.getFallback().message.seq, 2);
  });

  test('skips text that is not ready yet', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
    assert.equal(t.scanHistory([user('m1', 1), assistant(2, { display_text_ready: false })]), null);
  });

  test('detects failed, interrupted and cancelled turns', () => {
    for (const status of ['failed', 'interrupted', 'cancelled', 'canceled']) {
      const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
      const r = t.scanHistory([user('m1', 1), { session_id: S, seq: 2, payload: { role: 'assistant', status } }]);
      assert.equal(r.failed, true, status);
    }
  });

  test('ignores deleted rows, in-progress statuses, deltas, other sessions and user rows', () => {
    const t = createReplyTracker({ sessionId: S, messageId: 'm1' });
    t.observeRow(user('m1', 1));
    assert.equal(t.observeRow(assistant(2, { state: 'DELETED' })), null);
    for (const status of ['pending', 'streaming', 'in_progress', 'running']) {
      assert.equal(t.observeRow(assistant(3, { status })), null, status);
    }
    assert.equal(t.observeRow({ session_id: S, seq: 4, event_name: 'delta.text', display_text: 'partial' }), null);
    assert.equal(t.observeRow(assistant(5, { session_id: 'other' })), null);
    assert.equal(t.observeRow(user('m9', 0)), null);
    const done = t.observeRow({ session_id: S, seq: 6, event_name: 'delta.message_done', display_text: 'final' });
    assert.equal(done.message.display_text, 'final');
  });
});

// In-memory Hatch gateway: a Noise XX responder built on plain node:crypto, independent of src/noise.mjs.
class TestResponder {
  #ck = Buffer.alloc(32);
  #h;
  #key = null;
  #n = 0;
  constructor() {
    this.#ck.write(PROTOCOL);
    this.#h = createHash('sha256').update(this.#ck).digest();
    this.e = fixedKey(21);
    this.s = fixedKey(22);
  }
  #mix(b) { this.#h = createHash('sha256').update(cat(this.#h, b)).digest(); }
  #hkdf(input) {
    const prk = createHmac('sha256', this.#ck).update(input).digest();
    const a = createHmac('sha256', prk).update(Buffer.of(1)).digest();
    return [a, createHmac('sha256', prk).update(cat(a, Buffer.of(2))).digest()];
  }
  #dh(priv, pubBytes) { [this.#ck, this.#key] = this.#hkdf(diffieHellman({ privateKey: priv, publicKey: importPub(pubBytes) })); this.#n = 0; }
  #seal(key, n, aad, plain) {
    const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(n), 4);
    const c = createCipheriv('aes-256-gcm', key, iv); c.setAAD(aad);
    return cat(c.update(plain), c.final(), c.getAuthTag());
  }
  #open(key, n, aad, sealed) {
    const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(n), 4);
    const d = createDecipheriv('aes-256-gcm', key, iv); d.setAAD(aad); d.setAuthTag(sealed.subarray(-16));
    return cat(d.update(sealed.subarray(0, -16)), d.final());
  }
  #encField(plain) { const out = this.#seal(this.#key, this.#n++, this.#h, plain); this.#mix(out); return out; }
  #decField(sealed) { const out = this.#open(this.#key, this.#n++, this.#h, sealed); this.#mix(sealed); return out; }

  handleFirst(msg1) {
    this.re = msg1.subarray(0, 32);
    this.firstPayload = msg1.subarray(32);
    this.#mix(this.re);
    this.#mix(this.firstPayload);
    this.#mix(rawPub(this.e));
    this.#dh(this.e, this.re);
    const sealedStatic = this.#encField(rawPub(this.s));
    this.#dh(this.s, this.re);
    return cat(rawPub(this.e), sealedStatic, this.#encField(Buffer.from('responder ok')));
  }
  handleThird(msg3) {
    const rs = this.#decField(msg3.subarray(0, 48));
    this.#dh(this.e, rs);
    this.thirdPayload = this.#decField(msg3.subarray(48));
    const [c2s, s2c] = this.#hkdf(EMPTY);
    let rxN = 0; let txN = 0;
    this.receive = (b) => this.#open(c2s, rxN++, EMPTY, b);
    this.send = (b) => this.#seal(s2c, txN++, EMPTY, b);
  }
}

function makeGateway(routes) {
  const sockets = [];
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.resets = [];
      this.requests = [];
      this.responder = new TestResponder();
      this.phase = 1;
      this.reassembler = new FrameReassembler();
      sockets.push(this);
      setImmediate(() => { this.readyState = 1; this.onopen?.(); });
    }
    deliver(bytes) {
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      setImmediate(() => this.readyState === 1 && this.onmessage?.({ data: copy }));
    }
    respond(frame) {
      const response = encode('ServiceResponse', { payload: encode('ServiceFrame', frame) });
      const total = Math.max(1, Math.ceil(response.length / MAX_CHUNK_BYTES));
      for (let i = 0; i < total; i++) {
        const tf = encode('NoiseTransportFrame', {
          chunk_id: 77n + BigInt(frame.stream_id), chunk_index: i, total_chunks: total,
          payload: response.subarray(i * MAX_CHUNK_BYTES, (i + 1) * MAX_CHUNK_BYTES),
        });
        this.deliver(this.responder.send(tf));
      }
    }
    send(data) {
      const bytes = Buffer.from(data);
      this.sent.push(bytes);
      if (this.phase === 1) { this.phase = 3; this.deliver(this.responder.handleFirst(bytes)); return; }
      if (this.phase === 3) { this.phase = 0; this.responder.handleThird(bytes); return; }
      const whole = this.reassembler.push(this.responder.receive(bytes));
      if (!whole) return;
      const request = decode('ServiceRequest', whole);
      const frame = decode('ServiceFrame', request.payload);
      if (frame.reset) { this.resets.push(frame.stream_id); return; }
      const req = frame.request;
      const record = { streamId: frame.stream_id, service: request.service ?? 0, verb: req.verb, path: req.path, headers: req.headers ?? [], body: req.body ?? EMPTY };
      this.requests.push(record);
      const route = routes[`${req.verb} ${req.path.split('?')[0]}`] ?? routes.default;
      const reply = (fields) => this.respond({ stream_id: frame.stream_id, ...fields });
      route(record, reply, this);
    }
    close() { this.readyState = 3; }
  }
  return { MockWebSocket, sockets };
}

const json = (value) => Buffer.from(JSON.stringify(value));
const okJson = (value, status = 200) => (_req, reply) => reply({ response: { status, body: json(value), end_body: true } });

describe('MuseRpcClient over an in-memory gateway', () => {
  const creds = { vmId: 'vm-test', token: 'tok-SECRET', notaryToken: 'not-SECRET' };
  const big = Buffer.alloc(200_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  const SID = 'side-chat-1';

  const routes = {
    'GET /api/session/list': (req, reply) => setTimeout(() => reply({ response: { status: 200, body: json({ sessions: [{ id: 'a' }] }), end_body: true } }), 5),
    'GET /fs/raw/workspace/out/final%209x16.mp4': (req, reply) => setTimeout(() => {
      reply({ response: { status: 200, headers: [{ key: 'Content-Type', value: 'video/mp4' }], body: big.subarray(0, 70_000) } });
      reply({ body_chunk: { data: big.subarray(70_000) } });
      reply({ body_chunk: { end_body: true } });
    }, 25),
    'POST /fs/write': okJson({ ok: true }),
    'POST /chat/stream': (req, reply) => reply({ response: { status: 200, body: Buffer.from(`: ping\ndata: ${JSON.stringify({ result: { session_id: SID, message_id: 'msg-1' } })}\n\n`) } }),
    'POST /chat/subscribe': (req, reply) => {
      const rows = [
        { event: 'message.user', payload: { session_id: SID, role: 'user', message_id: 'msg-1', seq: 10 } },
        { event: 'delta.text', payload: { session_id: SID, seq: 11, display_text: 'Hel' } },
        { event: 'message.assistant', payload: { session_id: SID, role: 'assistant', seq: 12, status: 'streaming', display_text: 'Hel' } },
        { event: 'message.assistant', payload: { session_id: SID, role: 'assistant', seq: 13, reply_to_message_id: '', display_text: 'Hello from Muse' } },
      ];
      reply({ response: { status: 200, body: Buffer.from(rows.map((r) => `data: ${JSON.stringify(r)}\n`).join('')) } });
    },
    'GET /chat/history': okJson({ result: { chat_events: [] } }),
    default: okJson({ error: 'not found' }, 404),
  };

  test('handshakes, multiplexes requests and downloads binary bodies', async () => {
    const { MockWebSocket, sockets } = makeGateway(routes);
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    assert.equal(client.connected, false);
    assert.ok(!JSON.stringify(client).includes('SECRET'));
    const info = await client.connect(2000);
    assert.equal(client.connected, true);
    assert.equal(client.vmId, 'vm-test');
    assert.equal(info.msg2PayloadBytes, 'responder ok'.length);
    assert.equal(info.msg2Bytes, 32 + 48 + 'responder ok'.length + 16);

    const ws = sockets[0];
    const url = new URL(ws.url);
    assert.equal(url.host, GATEWAY_HOST);
    assert.equal(url.pathname, GATEWAY_PATH);
    assert.equal(url.searchParams.get('vm_id'), 'vm-test');
    assert.equal(url.searchParams.get('auth_token'), 'tok-SECRET');
    assert.equal(url.searchParams.get('notary_token'), 'not-SECRET');
    assert.equal(url.searchParams.get('app_id'), 'hatch-web');
    assert.ok(url.searchParams.get('request_id'));
    assert.deepEqual(ws.responder.firstPayload.subarray(0, 2), Buffer.from([0x0a, 32]));
    assert.equal(ws.responder.thirdPayload.length, 0);

    const [raw, sessions, written] = await Promise.all([
      client.fsRaw('/workspace/out/final 9x16.mp4'),
      client.listSessions(),
      client.fsWrite('workspace/a.txt', 'hello'),
    ]);
    assert.equal(raw.status, 200);
    assert.equal(raw.headers['content-type'], 'video/mp4');
    assert.ok(raw.body.equals(big));
    assert.deepEqual(sessions.json, { sessions: [{ id: 'a' }] });
    assert.deepEqual(written.json, { ok: true });
    assert.deepEqual(ws.requests.map((r) => r.streamId), [1n, 2n, 3n]);
    assert.ok(ws.requests.every((r) => r.headers.some((h) => h.key === 'x-app-id' && h.value === 'hatch-web')));
    const writeBody = JSON.parse(ws.requests[2].body);
    assert.deepEqual(writeBody, { path: 'workspace/a.txt', data_base64: Buffer.from('hello').toString('base64'), overwrite: true, append: false, create_parent: true });

    const notFound = await client.fsStat('missing');
    assert.equal(notFound.status, 404);
    client.close();
    assert.equal(client.connected, false);
    await assert.rejects(client.listSessions(), /not connected/);
  });

  test('chunks fsWrite with overwrite, append and create_parent flags', async () => {
    const { MockWebSocket, sockets } = makeGateway(routes);
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    await client.connect(2000);
    const data = Buffer.from('0123456789');
    await client.fsWrite('workspace/x.bin', data, { chunkBytes: 4 });
    const bodies = sockets[0].requests.map((r) => JSON.parse(r.body));
    assert.deepEqual(bodies.map((b) => [b.overwrite, b.append, b.create_parent]), [[true, false, true], [false, true, false], [false, true, false]]);
    assert.ok(Buffer.concat(bodies.map((b) => Buffer.from(b.data_base64, 'base64'))).equals(data));
    client.close();
  });

  test('sendAndWait dispatches, cancels the dispatch stream and correlates the reply', async () => {
    const { MockWebSocket, sockets } = makeGateway(routes);
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    await client.connect(2000);
    const reply = await client.sendAndWait({ sessionId: SID, text: 'Is the skill visible?', timeoutMs: 3000 });
    assert.equal(reply.sessionId, SID);
    assert.equal(reply.messageId, 'msg-1');
    assert.equal(reply.message.display_text, 'Hello from Muse');
    assert.equal(reply.message.seq, 13);
    const ws = sockets[0];
    const dispatch = ws.requests.find((r) => r.path === '/chat/stream');
    assert.deepEqual(JSON.parse(dispatch.body), { items: [{ type: 'text', text: 'Is the skill visible?' }], session_id: SID });
    assert.ok(dispatch.headers.some((h) => h.key === 'x-request-id'));
    const subscribe = ws.requests.find((r) => r.path === '/chat/subscribe');
    assert.equal(JSON.parse(subscribe.body).session_id, SID);
    await new Promise((r) => setImmediate(r));
    assert.ok(ws.resets.includes(dispatch.streamId), 'dispatch stream reset after ack');
    assert.ok(ws.resets.includes(subscribe.streamId), 'subscription reset after reply');
    client.close();
  });

  test('waitForAssistantReply recovers from history when subscribe is unavailable', async () => {
    const historyRoutes = {
      ...routes,
      'POST /chat/subscribe': okJson({ error: 'unsupported' }, 404),
      'GET /chat/history': okJson({ result: { chat_events: [
        { seq: 5, payload: { session_id: SID, role: 'user', message_id: 'msg-1' } },
        { seq: 6, payload: { session_id: SID, role: 'assistant', display_text: '', attachments: [{ path: 'img.png' }] } },
        { seq: 7, payload: { session_id: SID, role: 'assistant', reply_to_message_id: '', display_text: 'Done' } },
      ] } }),
    };
    const { MockWebSocket } = makeGateway(historyRoutes);
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    await client.connect(2000);
    const reply = await client.waitForAssistantReply({ sessionId: SID, messageId: 'msg-1', timeoutMs: 3000 });
    assert.equal(reply.source, 'history');
    assert.equal(reply.message.display_text, 'Done');
    client.close();
  });

  test('a failed assistant turn rejects', async () => {
    const { MockWebSocket } = makeGateway({
      ...routes,
      'POST /chat/subscribe': (req, reply) => reply({ response: { status: 200, body: Buffer.from(`data: ${JSON.stringify({ payload: { session_id: SID, role: 'assistant', reply_to_message_id: 'msg-1', status: 'failed' } })}\n`) } }),
    });
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    await client.connect(2000);
    await assert.rejects(client.waitForAssistantReply({ sessionId: SID, messageId: 'msg-1', timeoutMs: 3000 }), /unsuccessfully/);
    client.close();
  });

  test('connection errors never include the gateway URL secrets', async () => {
    class ThrowingWebSocket { constructor(url) { throw new Error(`Invalid URL: ${url}`); } }
    const client = new MuseRpcClient(creds, { WebSocketImpl: ThrowingWebSocket });
    await assert.rejects(client.connect(100), (error) => {
      assert.ok(!error.message.includes('SECRET'), error.message);
      assert.ok(error.message.includes('[REDACTED]'));
      return true;
    });

    class ClosingWebSocket { constructor() { setImmediate(() => this.onclose?.({ code: 1008 })); } close() {} }
    await assert.rejects(new MuseRpcClient(creds, { WebSocketImpl: ClosingWebSocket }).connect(500), /closed before open \(code=1008\)/);
    assert.throws(() => new MuseRpcClient({ vmId: 'v' }), /vmId and token/);
  });

  test('a dropped socket fails in-flight requests', async () => {
    const { MockWebSocket, sockets } = makeGateway({ ...routes, 'GET /api/session/list': () => {} });
    const client = new MuseRpcClient(creds, { WebSocketImpl: MockWebSocket });
    await client.connect(2000);
    const pending = client.listSessions();
    setImmediate(() => sockets[0].onclose({ code: 1006 }));
    await assert.rejects(pending, /code=1006/);
    assert.equal(client.connected, false);
  });
});

describe('ConnectionManager', () => {
  function fakeClients() {
    const made = [];
    const createClientFn = (creds) => {
      const client = {
        creds, connected: false, closed: false, handshakeMs: 12,
        async connect() { this.connected = true; },
        close() { this.closed = true; this.connected = false; },
      };
      made.push(client);
      return client;
    };
    return { made, createClientFn };
  }

  test('reuses a connected client and reports meta without secrets', async () => {
    const { made, createClientFn } = fakeClients();
    let mints = 0;
    const resolveCredsFn = async () => ({ vmId: `vm-${++mints}`, vmName: 'n', vmType: 'cvm', vmState: 'RUNNING', mintMs: 40, token: 't' });
    const manager = new ConnectionManager({ resolveCredsFn, createClientFn });
    const [a, b] = await Promise.all([manager.getClient(), manager.getClient()]);
    assert.equal(a.client, b.client);
    assert.deepEqual(a.meta, { vmId: 'vm-1', vmName: 'n', vmType: 'cvm', vmState: 'RUNNING', mintMs: 40, handshakeMs: 12 });
    const fresh = await manager.getClient({ forceRefresh: true });
    assert.equal(fresh.meta.vmId, 'vm-2');
    assert.equal(made[0].closed, true);
    manager.close();
    assert.equal(made[1].closed, true);
  });

  test('withClient retries once with fresh credentials on 401/403 or disconnect', async () => {
    const { made, createClientFn } = fakeClients();
    let mints = 0;
    const manager = new ConnectionManager({ resolveCredsFn: async () => ({ vmId: `vm-${++mints}`, token: 't' }), createClientFn });

    let calls = 0;
    const result = await manager.withClient(async (client) => (++calls === 1 ? { status: 401 } : { status: 200, vm: client.creds.vmId }));
    assert.deepEqual(result, { status: 200, vm: 'vm-2' });

    calls = 0;
    const afterDrop = await manager.withClient(async (client) => {
      if (++calls === 1) { client.connected = false; throw new Error('WebSocket closed (code=1006)'); }
      return 'ok';
    });
    assert.equal(afterDrop, 'ok');
    assert.equal(mints, 3);

    await assert.rejects(manager.withClient(async () => { throw new Error('bad input'); }), /bad input/);
    calls = 0;
    await assert.rejects(manager.withClient(async () => { calls++; throw new Error('HTTP 403'); }), /403/);
    assert.equal(calls, 2, 'retried exactly once');
    manager.close();
    assert.ok(made.every((c) => c.closed || !c.connected));
  });
});
