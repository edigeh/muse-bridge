import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  STEPS, LIVE_LIMITS, buildStepPrompt, createJobState, legalActions, parseJsonReply, reduceJobState,
} from '../src/pipeline.mjs';
import * as operations from '../src/operations.mjs';
import {
  DEFAULT_REMOTE_SKILL_DIR, SKILL_FILES, downloadFileVerified, installProductVideoSkill, runDoctor,
  runProductVideoJob, sha256Hex, uploadFileVerified,
} from '../src/operations.mjs';
import { parseCliArgs, runCli } from '../src/cli.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');

function createMockClient({ corruptRaw = false, replies = [], statShape = 'size' } = {}) {
  const files = new Map();
  const calls = [];
  const sent = [];
  let replyIndex = 0;
  const ok = (json = { ok: true }) => ({ status: 200, headers: {}, json });
  return {
    files, calls, sent, vmId: 'vm-test', handshakeMs: 12,
    async listSessions() { calls.push(['listSessions']); return ok({ sessions: [{ id: 'a' }, { id: 'b' }] }); },
    async fsWrite(path, data) {
      calls.push(['fsWrite', path]);
      files.set(path, Buffer.from(data));
      return ok();
    },
    async fsStat(path) {
      calls.push(['fsStat', path]);
      const f = files.get(path);
      if (!f) return { status: 404, headers: {}, json: { error: 'not found' } };
      return ok(statShape === 'size' ? { size: f.length } : { result: { stat: { size: f.length } } });
    },
    async fsRaw(path) {
      calls.push(['fsRaw', path]);
      const f = files.get(path);
      if (!f) return { status: 404, headers: {} };
      const body = Buffer.from(f);
      if (corruptRaw) body[0] ^= 0xff;
      return { status: 200, headers: {}, body };
    },
    async fsDelete(path, opts) {
      calls.push(['fsDelete', path, opts]);
      files.delete(path);
      return ok();
    },
    async fsList(path = '/') { calls.push(['fsList', path]); return ok({ entries: [...files.keys()] }); },
    async startSession(id = 'side-chat-1') { calls.push(['startSession', id]); return { ...ok(), sessionId: id }; },
    async archiveSession(id) { calls.push(['archiveSession', id]); return ok(); },
    async deleteSession(id) { calls.push(['deleteSession', id]); return ok(); },
    async chatHistory(id) { calls.push(['chatHistory', id]); return ok({ chat_events: [] }); },
    async sendAndWait({ sessionId, text, timeoutMs }) {
      calls.push(['sendAndWait', sessionId]);
      sent.push({ sessionId, text, timeoutMs });
      const reply = replies[replyIndex++];
      const value = typeof reply === 'function' ? reply(files) : reply;
      return { sessionId, messageId: `m${replyIndex}`, source: 'history', message: { display_text: value } };
    },
  };
}

function createManager(client, meta = { vmId: 'vm-test', vmType: 'standard', mintMs: 100, handshakeMs: 12 }) {
  return {
    withClientCalls: 0,
    async getClient() { return { client, meta }; },
    async withClient(fn) { this.withClientCalls += 1; return fn(client, meta); },
    close() {},
  };
}

function sink() {
  let data = '';
  return { write(chunk) { data += chunk; return true; }, get text() { return data; } };
}

let tmp;
before(async () => { tmp = await mkdtemp(join(tmpdir(), 'muse-bridge-test-')); });
after(async () => { await rm(tmp, { recursive: true, force: true }); });

describe('pipeline state machine', () => {
  const base = () => createJobState({ outputDir: 'workspace/user/job1', product: 'VESPER NIGHT OIL' });
  const run = (state, step, result = {}) => reduceJobState(
    reduceJobState(state, { type: 'STEP_STARTED', step }), { type: 'STEP_SUCCEEDED', step, result });

  test('exports constants', () => {
    assert.deepEqual(STEPS, ['connect', 'upload_asset', 'generate_image', 'iterate_image',
      'generate_video', 'iterate_video', 'edit_vm_9x16', 'download_verify']);
    assert.equal(LIVE_LIMITS.maxImageCallsPerMessage, 4);
    assert.equal(LIVE_LIMITS.maxSuccessfulVideosPerMessage, 6);
    assert.ok(Object.isFrozen(STEPS) && Object.isFrozen(LIVE_LIMITS));
  });

  test('createJobState validates inputs and defaults', () => {
    const s = base();
    assert.equal(s.durationSec, 6);
    assert.equal(s.dryRun, false);
    assert.equal(s.title, 'VESPER NIGHT OIL');
    assert.throws(() => createJobState({ outputDir: '~/x', product: 'p' }), /home-relative/);
    assert.throws(() => createJobState({ outputDir: '$HOME/x', product: 'p' }), /home-relative/);
    assert.throws(() => createJobState({ outputDir: '/abs', product: 'p' }), /absolute/);
    assert.throws(() => createJobState({ outputDir: 'a/../b', product: 'p' }), /\.\./);
    assert.throws(() => createJobState({ outputDir: 'a', product: '' }), /product/);
    assert.throws(() => createJobState({ outputDir: 'a', product: 'p', durationSec: -1 }), /durationSec/);
  });

  test('legal full path with optional iterations', () => {
    let s = base();
    assert.deepEqual(legalActions(s).filter((a) => a.type === 'STEP_STARTED').map((a) => a.step), ['connect']);
    s = run(s, 'connect');
    s = run(s, 'upload_asset');
    s = run(s, 'generate_image', { snapshot_id: 'img-1' });
    const next = legalActions(s).filter((a) => a.type === 'STEP_STARTED').map((a) => a.step);
    assert.deepEqual(next, ['iterate_image', 'generate_video']);
    s = run(s, 'iterate_image');
    s = run(s, 'generate_video', { snapshot_id: 'vid-1' });
    s = run(s, 'iterate_video');
    s = run(s, 'edit_vm_9x16', { sha256: 'a'.repeat(64) });
    s = run(s, 'download_verify');
    assert.equal(Object.keys(s.done).length, 8);
    assert.deepEqual(legalActions(s), [{ type: 'RESET_JOB' }]);
  });

  test('illegal transitions throw', () => {
    const s = base();
    assert.throws(() => reduceJobState(s, { type: 'STEP_STARTED', step: 'upload_asset' }), /Complete connect first/);
    assert.throws(() => reduceJobState(s, { type: 'STEP_SUCCEEDED', step: 'connect' }), /Only the active step/);
    assert.throws(() => reduceJobState(s, { type: 'BOGUS' }), /Unknown action/);
    const active = reduceJobState(s, { type: 'STEP_STARTED', step: 'connect' });
    assert.throws(() => reduceJobState(active, { type: 'STEP_STARTED', step: 'connect' }), /Wait for connect/);
    assert.throws(() => reduceJobState(active, { type: 'RESET_JOB' }), /Wait for connect/);
    let done = run(run(run(run(s, 'connect'), 'upload_asset'), 'generate_image', { snapshot_id: 'x' }), 'generate_video');
    assert.throws(() => reduceJobState(done, { type: 'STEP_STARTED', step: 'iterate_image' }), /passed/);
    assert.throws(() => reduceJobState(done, { type: 'STEP_STARTED', step: 'connect' }), /already completed/);
    done = run(done, 'edit_vm_9x16');
    assert.throws(() => reduceJobState(done, { type: 'STEP_STARTED', step: 'iterate_video' }), /passed/);
  });

  test('iterate steps require snapshot_id', () => {
    let s = run(run(run(base(), 'connect'), 'upload_asset'), 'generate_image', { snapshot_id: null });
    assert.throws(() => reduceJobState(s, { type: 'STEP_STARTED', step: 'iterate_image' }), /snapshot_id/);
    assert.ok(!legalActions(s).some((a) => a.step === 'iterate_image'));
    s = run(s, 'generate_video', {});
    assert.throws(() => reduceJobState(s, { type: 'STEP_STARTED', step: 'iterate_video' }), /snapshot_id/);
  });

  test('failure records reason and allows retry; reset clears progress', () => {
    let s = reduceJobState(base(), { type: 'STEP_STARTED', step: 'connect' });
    s = reduceJobState(s, { type: 'STEP_FAILED', step: 'connect', reason: 'boom' });
    assert.deepEqual(s.failure, { step: 'connect', reason: 'boom' });
    assert.equal(s.active, null);
    s = run(s, 'connect');
    assert.equal(s.failure, null);
    const r = reduceJobState(s, { type: 'RESET_JOB', outputDir: 'workspace/user/job2' });
    assert.deepEqual(r.done, {});
    assert.equal(r.outputDir, 'workspace/user/job2');
    assert.equal(r.product, 'VESPER NIGHT OIL');
  });
});

describe('buildStepPrompt', () => {
  const s0 = createJobState({ outputDir: 'workspace/user/job1', product: 'Amber Oil', title: 'AMBER', durationSec: 5 });
  const extract = (prompt) => JSON.parse(prompt.match(/exactly once with (\{.*?\})\. Ensure/)[1]);

  test('generate_image prompt references skill, png, home-relative dir and image first', () => {
    const p = buildStepPrompt('generate_image', s0);
    assert.match(p, /~\/workspace\/custom-skills\/product-video\/SKILL\.md/);
    assert.match(p, /media\.generate_image/);
    const args = extract(p);
    assert.equal(args.output_format, 'png');
    assert.equal(args.output_dir, 'workspace/user/job1');
    assert.ok(!args.output_dir.includes('~') && !args.output_dir.includes('$'));
    assert.deepEqual(args.prompt[0], { kind: 'image', value: 'workspace/user/job1/sample_product.png' });
    assert.equal(args.prompt[1].kind, 'text');
    assert.equal(args.resume_from_snapshot_id, undefined);
  });

  test('iterate prompts use resume_from_snapshot_id; video uses latest image', () => {
    const s = { ...s0, done: { generate_image: { snapshot_id: 'img-9' }, iterate_image: {}, generate_video: { snapshot_id: 'vid-9' } } };
    const ii = extract(buildStepPrompt('iterate_image', s));
    assert.equal(ii.resume_from_snapshot_id, 'img-9');
    assert.equal(ii.output_format, 'png');
    const iv = extract(buildStepPrompt('iterate_video', s));
    assert.equal(iv.resume_from_snapshot_id, 'vid-9');
    assert.equal(iv.output_format, undefined);
    const gv = extract(buildStepPrompt('generate_video', s));
    assert.equal(gv.prompt[0].value, 'workspace/user/job1/refined_image.png');
    assert.throws(() => buildStepPrompt('iterate_video', s0), /snapshot_id/);
  });

  test('edit prompt runs the assembler on the latest video', () => {
    const p = buildStepPrompt('edit_vm_9x16', s0);
    assert.match(p, /node ~\/workspace\/custom-skills\/product-video\/assemble_9x16\.mjs/);
    assert.match(p, /--input ~\/workspace\/user\/job1\/gen_raw\.mp4/);
    assert.match(p, /--duration 5/);
    assert.match(p, /--title "AMBER"/);
    assert.match(p, /manifest\.json/);
    const p2 = buildStepPrompt('edit_vm_9x16', { ...s0, done: { iterate_video: {} } });
    assert.match(p2, /refined_video\.mp4/);
    assert.throws(() => buildStepPrompt('connect', s0), /No Muse prompt/);
  });
});

describe('parseJsonReply', () => {
  test('raw, fenced, prose and nested', () => {
    assert.deepEqual(parseJsonReply('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJsonReply('Done!\n```json\n{"snapshot_id":"s1","saved":true}\n```\nThanks'), { snapshot_id: 's1', saved: true });
    assert.deepEqual(parseJsonReply('```\n{"b":2}\n```'), { b: 2 });
    assert.deepEqual(parseJsonReply('Here you go: {"sha256":"ab","x":{"y":"}"}} cheers'), { sha256: 'ab', x: { y: '}' } });
    assert.deepEqual(parseJsonReply('noise {not json} then {"ok":true}'), { ok: true });
    assert.deepEqual(parseJsonReply({ already: true }), { already: true });
  });
  test('rejects empty, arrays and junk', () => {
    assert.throws(() => parseJsonReply(''), /Empty/);
    assert.throws(() => parseJsonReply('[1,2]'), /No JSON object/);
    assert.throws(() => parseJsonReply('no braces here'), /No JSON object/);
    assert.throws(() => parseJsonReply('{broken'), /No JSON object/);
  });
});

describe('operations', () => {
  test('constants and sha256Hex', () => {
    assert.equal(DEFAULT_REMOTE_SKILL_DIR, 'workspace/custom-skills/product-video');
    assert.deepEqual(SKILL_FILES, ['SKILL.md', 'assemble_9x16.mjs']);
    assert.equal(sha256Hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('runDoctor probes, verifies and cleans up', async () => {
    const client = createMockClient({ statShape: 'nested' });
    const report = await runDoctor({ connectionManager: createManager(client) });
    assert.equal(report.ok, true);
    assert.equal(report.vmId, 'vm-test');
    assert.equal(report.vmType, 'standard');
    assert.equal(report.mintMs, 100);
    assert.equal(report.sessionCount, 2);
    assert.equal(report.probeBytes, 4096);
    assert.match(report.probeSha256, /^[0-9a-f]{64}$/);
    assert.equal(report.deleteStatus, 200);
    assert.equal(client.files.size, 0);
    const written = client.calls.find((c) => c[0] === 'fsWrite')[1];
    assert.match(written, /^workspace\/user\/\.muse-bridge-doctor-[0-9a-f-]{36}\.bin$/);
    assert.ok(client.calls.some((c) => c[0] === 'fsDelete' && c[1] === written));
  });

  test('runDoctor cleans up even when verification fails', async () => {
    const client = createMockClient({ corruptRaw: true });
    await assert.rejects(runDoctor({ connectionManager: createManager(client) }), /SHA-256 mismatch/);
    assert.equal(client.files.size, 0);
    assert.ok(client.calls.some((c) => c[0] === 'fsDelete'));
  });

  test('installProductVideoSkill uploads and verifies each file', async () => {
    const dir = join(tmp, 'skill');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), '# skill\n');
    await writeFile(join(dir, 'assemble_9x16.mjs'), 'export {};\n');
    const client = createMockClient();
    const res = await installProductVideoSkill(client, { localSkillDir: dir });
    assert.equal(res.ok, true);
    assert.equal(res.remoteDir, DEFAULT_REMOTE_SKILL_DIR);
    assert.deepEqual(res.files.map((f) => f.remotePath), [
      'workspace/custom-skills/product-video/SKILL.md', 'workspace/custom-skills/product-video/assemble_9x16.mjs']);
    assert.equal(res.files[0].sha256, sha(Buffer.from('# skill\n')));
    assert.equal(res.files[0].bytes, 8);
    assert.ok(res.files.every((f) => f.verified === true));
    await assert.rejects(installProductVideoSkill(createMockClient({ corruptRaw: true }), { localSkillDir: dir }), /SHA-256 mismatch/);
  });

  test('uploadFileVerified and downloadFileVerified', async () => {
    const local = join(tmp, 'up.bin');
    const data = Buffer.from([1, 2, 3, 4, 5]);
    await writeFile(local, data);
    const client = createMockClient();
    const up = await uploadFileVerified(client, local, 'workspace/user/up.bin');
    assert.deepEqual({ ok: up.ok, bytes: up.bytes, sha256: up.sha256 }, { ok: true, bytes: 5, sha256: sha(data) });
    assert.equal(typeof up.writeMs, 'number');

    const out = join(tmp, 'nested', 'deep', 'down.bin');
    const down = await downloadFileVerified(client, 'workspace/user/up.bin', out, { expectedSha256: sha(data) });
    assert.equal(down.bytes, 5);
    assert.deepEqual(await readFile(out), data);
    await assert.rejects(downloadFileVerified(client, 'workspace/user/up.bin', out, { expectedSha256: '0'.repeat(64) }), /mismatch/);
    await assert.rejects(downloadFileVerified(client, 'missing', out), /HTTP 404/);
    await assert.rejects(uploadFileVerified(createMockClient({ corruptRaw: true }), local, 'x'), /mismatch/);
  });

  test('runProductVideoJob dry run plans without a client', async () => {
    const report = await runProductVideoJob(null, {
      imagePath: '/tmp/p.png', product: 'Amber Oil', remoteDir: 'workspace/user/amber', outDir: join(tmp, 'dry'), dryRun: true,
    });
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.steps.map((s) => s.step), ['connect', 'upload_asset', 'generate_image', 'generate_video', 'edit_vm_9x16', 'download_verify']);
    assert.match(report.steps[2].prompt, /output_format/);
    assert.equal(report.remote.final, 'workspace/user/amber/final_9x16.mp4');
  });

  const liveReplies = (finalBytes, { manifestSha } = {}) => [
    'Done. ```json\n{"snapshot_id":"img-1","saved":true}\n```',
    '{"snapshot_id":"vid-1","saved":true}',
    (files) => {
      files.set('workspace/user/amber/final_9x16.mp4', finalBytes);
      const s = manifestSha ?? sha(finalBytes);
      files.set('workspace/user/amber/manifest.json', Buffer.from(JSON.stringify({ files: [{ filename: 'final_9x16.mp4', sha256: s }] })));
      return `Assembled. {"sha256":"${sha(finalBytes)}","manifest":"manifest.json","qa_ok":true}`;
    },
  ];

  test('runProductVideoJob live mocked flow', async () => {
    const img = join(tmp, 'sample.png');
    await writeFile(img, Buffer.from('PNGDATA'));
    const finalBytes = Buffer.from('MP4-FINAL-BYTES');
    const client = createMockClient({ replies: liveReplies(finalBytes) });
    const outDir = join(tmp, 'live');
    const report = await runProductVideoJob(client, {
      imagePath: img, product: 'Amber Oil', remoteDir: 'workspace/user/amber', outDir, timeoutMs: 1234,
    });
    assert.equal(report.ok, true);
    assert.equal(report.sessionId, 'side-chat-1');
    assert.ok(client.calls.some((c) => c[0] === 'startSession'));
    assert.ok(client.files.has('workspace/user/amber/sample_product.png'));
    assert.deepEqual(report.snapshots, { image: 'img-1', video: 'vid-1' });
    assert.equal(report.finalSha256, sha(finalBytes));
    assert.deepEqual(await readFile(join(outDir, 'final_9x16.mp4')), finalBytes);
    assert.equal(client.sent.length, 3);
    assert.ok(client.sent.every((m) => m.sessionId === 'side-chat-1' && m.timeoutMs === 1234));
    assert.match(client.sent[2].text, /assemble_9x16\.mjs/);
    assert.deepEqual(report.steps.map((s) => s.step), ['connect', 'upload_asset', 'generate_image', 'generate_video', 'edit_vm_9x16', 'download_verify']);
  });

  test('runProductVideoJob reuses a given session and rejects manifest mismatch', async () => {
    const img = join(tmp, 'sample2.png');
    await writeFile(img, Buffer.from('PNG2'));
    const finalBytes = Buffer.from('FINAL2');
    const client = createMockClient({ replies: liveReplies(finalBytes, { manifestSha: 'f'.repeat(64) }) });
    const err = await runProductVideoJob(client, {
      imagePath: img, product: 'Amber Oil', remoteDir: 'workspace/user/amber', outDir: join(tmp, 'live2'), sessionId: 'given',
    }).catch((e) => e);
    assert.match(err.message, /manifest SHA-256 disagrees/);
    assert.equal(err.jobReport.failedStep, 'download_verify');
    assert.ok(!client.calls.some((c) => c[0] === 'startSession'));
    assert.ok(client.sent.every((m) => m.sessionId === 'given'));
  });

  test('runProductVideoJob fails on unsaved generation reply', async () => {
    const img = join(tmp, 'sample3.png');
    await writeFile(img, Buffer.from('PNG3'));
    const client = createMockClient({ replies: ['{"snapshot_id":"x","saved":false}'] });
    const err = await runProductVideoJob(client, { imagePath: img, product: 'P', remoteDir: 'workspace/user/p', outDir: join(tmp, 'l3') }).catch((e) => e);
    assert.match(err.message, /saved:true/);
    assert.equal(err.jobReport.failedStep, 'generate_image');
  });
});

describe('CLI parsing', () => {
  test('parses commands and flags', () => {
    assert.equal(parseCliArgs([]).command, 'help');
    assert.equal(parseCliArgs(['--help']).command, 'help');
    assert.equal(parseCliArgs(['doctor', '-h']).command, 'help');
    assert.deepEqual(parseCliArgs(['doctor', '--json']), { command: 'doctor', action: null, positionals: [], options: {}, json: true });
    const i = parseCliArgs(['install-skill', '--remote-dir', 'r/d', '--local-dir=./l']);
    assert.deepEqual(i.options, { remoteDir: 'r/d', localDir: './l' });
    assert.deepEqual(parseCliArgs(['fs', 'download', 'a', 'b', '--sha256', 'a'.repeat(64)]).positionals, ['a', 'b']);
    assert.equal(parseCliArgs(['fs', 'delete', 'x', '--recursive']).options.recursive, true);
    assert.equal(parseCliArgs(['fs', 'list']).positionals.length, 0);
    assert.equal(parseCliArgs(['sessions', 'start', '--id', 'u1']).options.id, 'u1');
    const c = parseCliArgs(['chat', 'send', '--session', 's', '--text', 'hi', '--timeout-ms', '5000']);
    assert.deepEqual(c.options, { session: 's', text: 'hi', timeoutMs: 5000 });
    const j = parseCliArgs(['job', 'run', '--image', 'p.png', '--product', 'Oil', '--title', 'T', '--remote-dir', 'w/d',
      '--out-dir', 'o', '--duration', '5', '--session', 's', '--dry-run', '--json']);
    assert.deepEqual(j.options, { image: 'p.png', product: 'Oil', title: 'T', remoteDir: 'w/d', outDir: 'o', duration: 5, session: 's', dryRun: true });
    assert.equal(j.json, true);
  });

  test('rejects invalid usage', () => {
    assert.throws(() => parseCliArgs(['bogus']), /Unknown command/);
    assert.throws(() => parseCliArgs(['fs']), /requires a subcommand/);
    assert.throws(() => parseCliArgs(['fs', 'zap']), /Unknown fs subcommand/);
    assert.throws(() => parseCliArgs(['fs', 'stat']), /requires 1 argument/);
    assert.throws(() => parseCliArgs(['fs', 'upload', 'a']), /requires 2 arguments/);
    assert.throws(() => parseCliArgs(['doctor', 'extra']), /unexpected argument/);
    assert.throws(() => parseCliArgs(['doctor', '--nope']), /Unknown option/);
    assert.throws(() => parseCliArgs(['fs', 'download', 'a', 'b', '--sha256', 'xyz']), /64 hex/);
    assert.throws(() => parseCliArgs(['chat', 'send', '--text', 'hi']), /--session/);
    assert.throws(() => parseCliArgs(['chat', 'send', '--session', 's']), /exactly one/);
    assert.throws(() => parseCliArgs(['chat', 'send', '--session', 's', '--text', 'a', '--file', 'f']), /exactly one/);
    assert.throws(() => parseCliArgs(['job', 'run', '--product', 'x']), /--image/);
    assert.throws(() => parseCliArgs(['job', 'run', '--image', 'x']), /--product/);
    assert.throws(() => parseCliArgs(['job', 'run', '--image', 'x', '--product', 'y', '--duration', 'abc']), /positive number/);
    assert.throws(() => parseCliArgs(['sessions', 'start', '--id']), /requires a value/);
  });
});

describe('CLI dispatch', () => {
  const cli = async (argv, deps = {}) => {
    const stdout = sink();
    const stderr = sink();
    const code = await runCli(argv, { stdout, stderr, ...deps });
    return { code, out: stdout.text, err: stderr.text };
  };

  test('help prints usage with exit 0', async () => {
    const r = await cli(['help']);
    assert.equal(r.code, 0);
    assert.match(r.out, /Usage: muse-bridge/);
  });

  test('credentials-script prints the browser snippet without connecting', async () => {
    const r = await cli(['credentials-script']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /\/api\/hatch\/token/);
    assert.match(r.out, /export MUSE_AUTH_TOKEN=/);
    const json = JSON.parse((await cli(['credentials-script', '--json'])).out);
    assert.equal(json.ok, true);
    assert.match(json.script, /\/api\/session/);
  });

  test('doctor without credentials fails with setup instructions instead of opening a browser', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('MUSE_')));
    const bin = new URL('../bin/muse-bridge.mjs', import.meta.url).pathname;
    await assert.rejects(promisify(execFile)(process.execPath, [bin, 'doctor'], { env, timeout: 10000 }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /No Muse credentials found/);
      assert.match(error.stderr, /MUSE_CREDENTIALS_COMMAND/);
      return true;
    });
  });

  test('doctor --json goes through runDoctor with the connection manager', async () => {
    const client = createMockClient();
    const r = await cli(['doctor', '--json'], { connectionManager: createManager(client), operations });
    assert.equal(r.code, 0, r.err);
    const json = JSON.parse(r.out);
    assert.equal(json.ok, true);
    assert.equal(json.probeBytes, 4096);
    const human = await cli(['doctor'], { connectionManager: createManager(createMockClient()), operations });
    assert.match(human.out, /doctor ok · vm vm-test/);
  });

  test('fs, sessions, chat commands dispatch via withClient', async () => {
    const client = createMockClient({ replies: ['hello from muse'] });
    const manager = createManager(client);
    const local = join(tmp, 'cli-up.txt');
    await writeFile(local, 'cli data');
    let r = await cli(['fs', 'upload', local, 'workspace/user/cli.txt', '--json'], { connectionManager: manager });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).sha256, sha(Buffer.from('cli data')));
    const out = join(tmp, 'cli-down.txt');
    r = await cli(['fs', 'download', 'workspace/user/cli.txt', out, '--sha256', sha(Buffer.from('cli data'))], { connectionManager: manager });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /downloaded/);
    r = await cli(['fs', 'stat', 'workspace/user/cli.txt', '--json'], { connectionManager: manager });
    assert.equal(JSON.parse(r.out).result.size, 8);
    r = await cli(['fs', 'delete', 'workspace/user/cli.txt', '--recursive', '--json'], { connectionManager: manager });
    assert.deepEqual(client.calls.at(-1), ['fsDelete', 'workspace/user/cli.txt', { recursive: true }]);
    r = await cli(['sessions', 'list', '--json'], { connectionManager: manager });
    assert.equal(JSON.parse(r.out).sessions.sessions.length, 2);
    r = await cli(['sessions', 'start', '--id', 'abc', '--json'], { connectionManager: manager });
    assert.equal(JSON.parse(r.out).sessionId, 'abc');
    r = await cli(['sessions', 'archive', 'abc'], { connectionManager: manager });
    assert.equal(r.code, 0);
    r = await cli(['chat', 'send', '--session', 'abc', '--text', 'ping'], { connectionManager: manager });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), 'hello from muse');
    r = await cli(['chat', 'history', 'abc', '--json'], { connectionManager: manager });
    assert.deepEqual(JSON.parse(r.out).history, { chat_events: [] });
    assert.ok(manager.withClientCalls >= 8);
  });

  test('job run --dry-run does not connect', async () => {
    const manager = { withClient() { throw new Error('should not connect'); }, getClient() { throw new Error('no'); } };
    const r = await cli(['job', 'run', '--image', 'p.png', '--product', 'Oil', '--remote-dir', 'workspace/user/oil', '--dry-run', '--json'],
      { connectionManager: manager });
    assert.equal(r.code, 0, r.err);
    assert.equal(JSON.parse(r.out).dryRun, true);
  });

  test('usage errors and operation errors exit 1 without leaking secrets', async () => {
    let r = await cli(['bogus']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Unknown command/);
    r = await cli(['bogus', '--json']);
    assert.equal(JSON.parse(r.out).ok, false);

    const leaky = {
      async withClient() { throw new Error('connect failed wss://h/v1/noise?auth_token=SUPERSECRET123&x=1 cookie=abcSECRET'); },
      async getClient() { throw new Error('auth_token=SUPERSECRET123'); },
    };
    r = await cli(['fs', 'list'], { connectionManager: leaky });
    assert.equal(r.code, 1);
    assert.match(r.err, /^error: connect failed/);
    assert.ok(!r.err.includes('SUPERSECRET123') && !r.err.includes('abcSECRET'));
    r = await cli(['doctor', '--json'], { connectionManager: leaky });
    assert.equal(r.code, 1);
    assert.ok(!r.out.includes('SUPERSECRET123'));
    assert.equal(JSON.parse(r.out).ok, false);

    const redact = (v) => (typeof v === 'string' ? v.replace(/hidden-value/g, '[R]') : v);
    const custom = { async withClient() { throw new Error('bad hidden-value'); } };
    r = await cli(['sessions', 'list'], { connectionManager: custom, redact });
    assert.match(r.err, /bad \[R\]/);

    r = await cli(['fs', 'list'], {});
    assert.equal(r.code, 1);
    assert.match(r.err, /No connection manager/);
  });
});
