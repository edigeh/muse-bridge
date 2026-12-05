// High-level Muse VM workflows shared by the CLI, MCP server and library callers.
// Clients and connection managers are injected; this module never imports the live transport.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { buildStepPrompt, createJobState, parseJsonReply, reduceJobState } from './pipeline.mjs';

export const DEFAULT_REMOTE_SKILL_DIR = 'workspace/custom-skills/product-video';
export const SKILL_FILES = Object.freeze(['SKILL.md', 'assemble_9x16.mjs']);
export const DEFAULT_JOB_ROOT = 'workspace/user/product-video-jobs';

const defaultLocalSkillDir = fileURLToPath(new URL('../vm-skill/product-video/', import.meta.url));
const SHA256_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const elapsed = (start) => Math.round(performance.now() - start);

function rpcData(res) {
  return res?.json?.result ?? res?.json;
}

function describeRpcError(data) {
  const err = data?.error;
  const text = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : '';
  return text ? `: ${text.slice(0, 200)}` : '';
}

export function checkedRpc(res, what) {
  if (!res || typeof res.status !== 'number') throw new Error(`${what} returned no response`);
  const data = rpcData(res);
  if (res.status < 200 || res.status >= 300 || data?.ok === false || (data && data.error)) {
    throw new Error(`${what} failed (HTTP ${res.status})${describeRpcError(data)}`);
  }
  return res;
}

function statSize(res) {
  const data = rpcData(res) ?? {};
  for (const value of [data.size, data.bytes, data.size_bytes, data.stat?.size, data.entry?.size, data.file?.size]) {
    const n = Number(value);
    if (value != null && value !== '' && Number.isFinite(n)) return n;
  }
  return null;
}

function rawBody(res, what) {
  if (res?.status !== 200) throw new Error(`${what} failed (HTTP ${res?.status ?? 'none'})`);
  const body = res.body;
  if (!body) throw new Error(`${what} returned no body`);
  return Buffer.isBuffer(body) ? body : Buffer.from(body);
}

function joinRemote(dir, name) {
  return `${String(dir).replace(/\/+$/, '')}/${name}`;
}

function probeBytes(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

export async function runDoctor({ connectionManager, probePrefix = 'workspace/user/.muse-bridge-doctor', probeSize = 4096 } = {}) {
  if (!connectionManager) throw new Error('connectionManager is required');
  const { client, meta = {} } = await connectionManager.getClient();
  const sessionsRes = checkedRpc(await client.listSessions(), 'sessions.list');
  const sessionsData = rpcData(sessionsRes);
  const sessions = Array.isArray(sessionsData) ? sessionsData : (sessionsData?.sessions ?? sessionsData?.items ?? []);

  const probe = probeBytes(probeSize);
  const probeSha256 = sha256Hex(probe);
  const probePath = `${probePrefix}-${randomUUID()}.bin`;
  let writeMs = null;
  let readMs = null;
  let deleteStatus = null;
  let primaryError = null;
  let wrote = false;
  try {
    const writeStart = performance.now();
    wrote = true;
    checkedRpc(await client.fsWrite(probePath, probe), 'fs.write probe');
    writeMs = elapsed(writeStart);
    const size = statSize(checkedRpc(await client.fsStat(probePath), 'fs.stat probe'));
    if (size !== probe.length) throw new Error(`fs.stat probe size ${size} != ${probe.length}`);
    const readStart = performance.now();
    const body = rawBody(await client.fsRaw(probePath), 'fs.raw probe');
    readMs = elapsed(readStart);
    if (body.length !== probe.length || sha256Hex(body) !== probeSha256) {
      throw new Error('fs.raw probe SHA-256 mismatch');
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    if (wrote) {
      try {
        const del = await client.fsDelete(probePath);
        deleteStatus = del?.status ?? null;
        if (!primaryError) checkedRpc(del, 'fs.delete probe');
      } catch (error) {
        if (!primaryError) throw error;
      }
    }
  }
  return {
    ok: true,
    vmId: meta.vmId ?? client.vmId ?? null,
    vmType: meta.vmType ?? null,
    mintMs: meta.mintMs ?? null,
    handshakeMs: meta.handshakeMs ?? client.handshakeMs ?? null,
    sessionCount: Array.isArray(sessions) ? sessions.length : 0,
    probeBytes: probe.length,
    probeSha256,
    writeMs,
    readMs,
    deleteStatus,
  };
}

async function writeAndVerify(client, remotePath, data, what) {
  const sha256 = sha256Hex(data);
  const writeStart = performance.now();
  checkedRpc(await client.fsWrite(remotePath, data), `fs.write ${what}`);
  const writeMs = elapsed(writeStart);
  const back = rawBody(await client.fsRaw(remotePath), `fs.raw ${what}`);
  if (back.length !== data.length) throw new Error(`${what} byte length mismatch (${back.length} != ${data.length})`);
  if (sha256Hex(back) !== sha256) throw new Error(`${what} SHA-256 mismatch after upload`);
  return { bytes: data.length, sha256, writeMs };
}

export async function installProductVideoSkill(client, { localSkillDir = defaultLocalSkillDir, remoteDir = DEFAULT_REMOTE_SKILL_DIR } = {}) {
  const files = [];
  for (const name of SKILL_FILES) {
    const data = await readFile(join(localSkillDir, name));
    const remotePath = joinRemote(remoteDir, name);
    const { bytes, sha256 } = await writeAndVerify(client, remotePath, data, name);
    files.push({ name, remotePath, bytes, sha256, verified: true });
  }
  return { ok: true, remoteDir, files };
}

export async function uploadFileVerified(client, localPath, remotePath) {
  const data = await readFile(localPath);
  const sha256 = sha256Hex(data);
  const writeStart = performance.now();
  checkedRpc(await client.fsWrite(remotePath, data), `fs.write ${remotePath}`);
  const writeMs = elapsed(writeStart);
  const size = statSize(checkedRpc(await client.fsStat(remotePath), `fs.stat ${remotePath}`));
  if (size !== data.length) throw new Error(`fs.stat ${remotePath} size ${size} != ${data.length}`);
  const back = rawBody(await client.fsRaw(remotePath), `fs.raw ${remotePath}`);
  if (back.length !== data.length || sha256Hex(back) !== sha256) {
    throw new Error(`Upload SHA-256 mismatch for ${remotePath}`);
  }
  return { ok: true, localPath, remotePath, bytes: data.length, sha256, writeMs };
}

export async function downloadFileVerified(client, remotePath, localPath, { expectedSha256 } = {}) {
  const start = performance.now();
  const body = rawBody(await client.fsRaw(remotePath), `fs.raw ${remotePath}`);
  const downloadMs = elapsed(start);
  const sha256 = sha256Hex(body);
  if (expectedSha256 && sha256 !== String(expectedSha256).toLowerCase()) {
    throw new Error(`Download SHA-256 mismatch for ${remotePath}: got ${sha256}, expected ${expectedSha256}`);
  }
  await mkdir(dirname(resolve(localPath)), { recursive: true });
  await writeFile(localPath, body);
  return { ok: true, remotePath, localPath, bytes: body.length, sha256, downloadMs };
}

export function replyText(res) {
  const message = res?.message ?? res?.reply ?? {};
  for (const value of [message.display_text, message.payload?.display_text, message.text, res?.text]) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

// Finds the SHA-256 recorded for final_9x16.mp4 in a manifest of unknown nesting.
export function manifestFinalSha256(manifest, fileName = 'final_9x16.mp4') {
  const seen = new Set();
  const visit = (node, key) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return null;
    seen.add(node);
    if (!Array.isArray(node)) {
      const label = [node.filename, node.name, node.file, node.path, node.output, key]
        .find((v) => typeof v === 'string' && (v === fileName || v.endsWith(`/${fileName}`)));
      const sha = typeof node.sha256 === 'string' ? node.sha256.toLowerCase() : null;
      if (label && sha && SHA256_RE.test(sha)) return sha;
    }
    for (const [childKey, child] of Object.entries(node)) {
      const found = visit(child, Array.isArray(node) ? undefined : childKey);
      if (found) return found;
    }
    return null;
  };
  const sha = visit(manifest);
  if (!sha) {
    for (const key of ['final', 'output']) {
      const value = manifest?.[key]?.sha256;
      if (typeof value === 'string' && SHA256_RE.test(value.toLowerCase())) return value.toLowerCase();
    }
  }
  return sha;
}

function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'product';
}

function validateGenerationReply(step, reply) {
  if (reply.saved !== true) throw new Error(`${step} reply did not confirm saved:true`);
  const snap = reply.snapshot_id;
  if (snap !== null && snap !== undefined && !(typeof snap === 'string' && /^[\w.:-]{1,256}$/.test(snap))) {
    throw new Error(`${step} reply has an invalid snapshot_id`);
  }
  return { saved: true, snapshot_id: snap ?? null };
}

export async function runProductVideoJob(client, {
  imagePath, product, title, remoteDir, outDir, durationSec = 6, sessionId, dryRun = false, timeoutMs = 600000,
} = {}) {
  if (!imagePath) throw new Error('imagePath is required');
  const workDir = remoteDir ?? `${DEFAULT_JOB_ROOT}/${slugify(product ?? '')}`;
  const localOut = resolve(outDir ?? join('out', basename(workDir)));
  let state = createJobState({ outputDir: workDir, product, title, durationSec, dryRun });
  const remote = {
    sample: `${state.outputDir}/sample_product.png`,
    manifest: `${state.outputDir}/manifest.json`,
    final: `${state.outputDir}/final_9x16.mp4`,
  };
  const local = { manifest: join(localOut, 'manifest.json'), final: join(localOut, 'final_9x16.mp4') };
  const base = {
    product: state.product, title: state.title, durationSec: state.durationSec,
    remoteDir: state.outputDir, outDir: localOut, imagePath, remote, local,
  };

  if (dryRun) {
    const plan = [];
    for (const step of ['connect', 'upload_asset', 'generate_image', 'generate_video', 'edit_vm_9x16', 'download_verify']) {
      state = reduceJobState(state, { type: 'STEP_STARTED', step });
      const prompt = ['generate_image', 'generate_video', 'edit_vm_9x16'].includes(step) ? buildStepPrompt(step, state) : null;
      plan.push({ step, ...(prompt ? { prompt } : {}) });
      state = reduceJobState(state, { type: 'STEP_SUCCEEDED', step, result: { planned: true } });
    }
    return { ok: true, dryRun: true, sessionId: sessionId ?? null, ...base, steps: plan };
  }

  if (!client) throw new Error('client is required for a live job');
  const jobStart = performance.now();
  const steps = [];
  let activeSession = sessionId ?? null;
  const report = () => ({ ...base, dryRun: false, sessionId: activeSession, steps, state });

  const runStep = async (step, fn) => {
    state = reduceJobState(state, { type: 'STEP_STARTED', step });
    const start = performance.now();
    try {
      const result = await fn();
      state = reduceJobState(state, { type: 'STEP_SUCCEEDED', step, result });
      steps.push({ step, ms: elapsed(start), result });
      return result;
    } catch (error) {
      state = reduceJobState(state, { type: 'STEP_FAILED', step, reason: error.message });
      steps.push({ step, ms: elapsed(start), error: error.message });
      error.jobReport = { ok: false, failedStep: step, ...report() };
      throw error;
    }
  };

  const ask = async (step) => {
    const prompt = buildStepPrompt(step, state);
    const res = await client.sendAndWait({ sessionId: activeSession, text: prompt, timeoutMs });
    return parseJsonReply(replyText(res));
  };

  await runStep('connect', async () => {
    if (!activeSession) {
      const started = checkedRpc(await client.startSession(), 'session.start');
      activeSession = started.sessionId;
      if (!activeSession) throw new Error('session.start returned no sessionId');
    }
    return { sessionId: activeSession, vmId: client.vmId ?? null, isolatedSession: !sessionId };
  });
  const upload = await runStep('upload_asset', () => uploadFileVerified(client, imagePath, remote.sample));
  const image = await runStep('generate_image', async () => validateGenerationReply('generate_image', await ask('generate_image')));
  const video = await runStep('generate_video', async () => validateGenerationReply('generate_video', await ask('generate_video')));
  const edit = await runStep('edit_vm_9x16', async () => {
    const reply = await ask('edit_vm_9x16');
    const sha = typeof reply.sha256 === 'string' ? reply.sha256.toLowerCase() : '';
    if (!SHA256_RE.test(sha)) throw new Error('edit_vm_9x16 reply did not include a valid sha256');
    return { sha256: sha, qa_ok: reply.qa_ok ?? null };
  });
  const verified = await runStep('download_verify', async () => {
    const manifestFile = await downloadFileVerified(client, remote.manifest, local.manifest);
    let manifest;
    try {
      manifest = JSON.parse(await readFile(local.manifest, 'utf8'));
    } catch {
      throw new Error('manifest.json is not valid JSON');
    }
    const manifestSha = manifestFinalSha256(manifest);
    if (!manifestSha) throw new Error('manifest.json does not record a SHA-256 for final_9x16.mp4');
    if (manifestSha !== edit.sha256) throw new Error('manifest SHA-256 disagrees with the assistant-reported SHA-256');
    const finalFile = await downloadFileVerified(client, remote.final, local.final, { expectedSha256: manifestSha });
    return { manifest: manifestFile, final: finalFile, manifestSha256: manifestSha, verified: true };
  });

  return {
    ok: true,
    ...report(),
    upload,
    snapshots: { image: image.snapshot_id, video: video.snapshot_id },
    finalSha256: verified.manifestSha256,
    final: verified.final,
    manifest: verified.manifest,
    totalMs: elapsed(jobStart),
  };
}
