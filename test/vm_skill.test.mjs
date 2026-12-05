import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  assembleVideo,
  buildFfmpegArgs,
  buildFilterGraph,
  computeSha256,
  escapeDrawtext,
  parseAssemblerArgs,
  parseEbur128Summary,
  probeMedia,
} from '../vm-skill/product-video/assemble_9x16.mjs';

const execFileAsync = promisify(execFile);
const SKILL_DIR = fileURLToPath(new URL('../vm-skill/product-video/', import.meta.url));

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'muse-vm-skill-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('SKILL.md states the operational constraints', async () => {
  const skill = await readFile(join(SKILL_DIR, 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: product-video\ndescription: .+\n---\n/);
  for (const required of [
    'media.generate_image',
    'media.generate_video',
    'resume_from_snapshot_id',
    'output_format: "png"',
    '{ "kind": "image", "value":',
    '{ "kind": "text", "value":',
    'product_try_on',
    'product_try_on_head_and_shoulders',
    'At most 4 `media.generate_image` calls per message',
    'At most 6 successful `media.generate_video` calls per message',
    'video budget',
    'about 10 s',
    'node ~/workspace/custom-skills/product-video/assemble_9x16.mjs',
    '--snapshot-image',
    '--snapshot-video',
    'frame_start.png',
    'frame_mid.png',
    'frame_end.png',
    '-16 LUFS',
    'loudnorm=I=-16:TP=-1.5:LRA=11',
    'SHA-256',
    'manifest.json',
  ]) {
    assert.ok(skill.includes(required), `SKILL.md is missing: ${required}`);
  }
  assert.match(skill, /do not expand `~` or `\$VAR`/);
  assert.match(skill, /Never pass `~\/\.\.\.` or `\$HOME\/\.\.\.`/);
  // Every output_dir example is home-relative or absolute, never ~ or $VAR.
  for (const m of skill.matchAll(/output_dir: "([^"]*)"/g)) {
    assert.doesNotMatch(m[1], /^~|\$/, `bad output_dir example: ${m[1]}`);
  }
});

test('assemble_9x16.mjs is an executable zero-dependency Node script', async () => {
  const path = join(SKILL_DIR, 'assemble_9x16.mjs');
  const src = await readFile(path, 'utf8');
  assert.ok(src.startsWith('#!/usr/bin/env node\n'));
  assert.ok((await stat(path)).mode & 0o111, 'not executable');
  for (const m of src.matchAll(/^import .* from '([^']+)';$/gm)) {
    assert.ok(m[1].startsWith('node:'), `non built-in import: ${m[1]}`);
  }
  const { stdout } = await execFileAsync(process.execPath, [path, '--help']);
  assert.match(stdout, /--input <raw\.mp4> --output <final_9x16\.mp4>/);
  await assert.rejects(execFileAsync(process.execPath, [path, '--output', 'x.mp4']), (err) => {
    assert.equal(err.code, 2);
    assert.match(err.stderr, /--input is required/);
    return true;
  });
});

test('importing the assembler does not run the CLI', async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    '--input-type=module', '-e',
    `await import(${JSON.stringify(new URL('../vm-skill/product-video/assemble_9x16.mjs', import.meta.url).href)}); console.log('imported');`,
  ]);
  assert.equal(stdout.trim(), 'imported');
  assert.equal(stderr, '');
});

test('escapeDrawtext escapes backslash, colon, quote, percent and filtergraph delimiters', () => {
  assert.equal(escapeDrawtext('VESPER NIGHT OIL'), 'VESPER NIGHT OIL');
  assert.equal(escapeDrawtext('a:b'), 'a\\\\:b');
  assert.equal(escapeDrawtext("it's"), "it\\\\\\'s");
  assert.equal(escapeDrawtext('50%'), '50\\\\\\\\%');
  assert.equal(escapeDrawtext('a\\b'), 'a\\\\\\\\\\\\\\\\b');
  assert.equal(escapeDrawtext('a,b;c[d]'), 'a\\,b\\;c\\[d\\]');
  assert.equal(escapeDrawtext('L1\r\nL2'), 'L1\nL2');
  assert.equal(escapeDrawtext(undefined), '');
});

test('escapeDrawtext output survives real ffmpeg filtergraph parsing', async () => {
  // metadata=print echoes the parsed value; drawtext's own expansion level
  // (\ and %) is stripped from the expected string.
  const raw = "A:b'c,d;e[f]g\nh";
  const value = escapeDrawtext(raw);
  const { stderr } = await execFileAsync('ffmpeg', [
    '-hide_banner', '-f', 'lavfi', '-i', 'testsrc2=size=32x32:rate=1:duration=1',
    '-filter_complex', `[0:v]metadata=mode=add:key=k:value=${value},metadata=mode=print[v]`,
    '-map', '[v]', '-f', 'null', '-',
  ]);
  const line = stderr.split('k=')[1];
  assert.ok(line.startsWith("A:b'c,d;e[f]g\nh"), `parsed as: ${JSON.stringify(line.slice(0, 30))}`);
});

test('buildFilterGraph builds the two-layer safe-margin graph', () => {
  const graph = buildFilterGraph();
  assert.equal(
    graph,
    '[0:v]split=2[bg][fg];' +
      '[bg]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280:(iw-720)/2:(ih-1280)/2,' +
      'gblur=sigma=24,eq=brightness=-0.06,setsar=1[bgblur];' +
      '[fg]scale=680:960:force_original_aspect_ratio=decrease,setsar=1[fgfit];' +
      '[bgblur][fgfit]overlay=x=(W-w)/2:y=(H-h)/2+(-40)[vout]',
  );
  assert.doesNotMatch(graph, /drawtext/);
});

test('buildFilterGraph adds drawtext with fontfile only when the font exists', async () => {
  await withTempDir(async (dir) => {
    const font = join(dir, 'Font.ttf');
    await writeFile(font, 'x');
    const withFont = buildFilterGraph({ title: "VESPER: 50% it's", fontPath: font, titleSize: 60 });
    assert.match(withFont, /\[bgblur\]\[fgfit\]overlay=x=\(W-w\)\/2:y=\(H-h\)\/2\+\(-40\)\[comp\];\[comp\]drawtext=/);
    assert.ok(withFont.includes(`fontfile=${font}:`));
    assert.ok(withFont.includes(`text=${escapeDrawtext("VESPER: 50% it's")}:`));
    assert.match(withFont, /fontsize=60:.*y=h-140-text_h\[vout\]$/);

    const noFont = buildFilterGraph({ title: 'T', fontPath: join(dir, 'missing.ttf') });
    assert.match(noFont, /drawtext=text=T:/);
    assert.doesNotMatch(noFont, /fontfile/);
    assert.doesNotMatch(buildFilterGraph({ title: '   ' }), /drawtext/);
  });
});

test('buildFfmpegArgs with audio normalizes loudness to -16 LUFS', () => {
  const args = buildFfmpegArgs({ inputPath: 'in.mp4', outputPath: 'out.mp4', filterGraph: 'G' });
  assert.deepEqual(args, [
    '-y', '-i', 'in.mp4', '-t', '6', '-filter_complex', 'G', '-map', '[vout]',
    '-map', '0:a:0', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
    '-movflags', '+faststart', 'out.mp4',
  ]);
  const raw = buildFfmpegArgs({ inputPath: 'i', outputPath: 'o', filterGraph: 'G', normalizeAudio: false, durationSec: 4, fps: 30 });
  assert.ok(raw.includes('0:a:0'));
  assert.ok(!raw.includes('-af'));
  assert.deepEqual(raw.slice(raw.indexOf('-t'), raw.indexOf('-t') + 2), ['-t', '4']);
  assert.deepEqual(raw.slice(raw.indexOf('-r'), raw.indexOf('-r') + 2), ['-r', '30']);
});

test('buildFfmpegArgs handles video-only inputs', () => {
  const silent = buildFfmpegArgs({ inputPath: 'i', outputPath: 'o', filterGraph: 'G', hasAudio: false });
  assert.deepEqual(silent, [
    '-y', '-i', 'i', '-t', '6', '-filter_complex', 'G', '-map', '[vout]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '24', '-an',
    '-movflags', '+faststart', 'o',
  ]);
  const ensured = buildFfmpegArgs({ inputPath: 'i', outputPath: 'o', filterGraph: 'G', hasAudio: false, ensureAudio: true });
  assert.ok(!ensured.includes('0:a:0'));
  assert.ok(!ensured.includes('-af'));
  assert.ok(ensured.includes('anullsrc=channel_layout=stereo:sample_rate=48000'));
  assert.ok(ensured.indexOf('anullsrc=channel_layout=stereo:sample_rate=48000') < ensured.indexOf('-filter_complex'));
  assert.deepEqual(ensured.slice(ensured.indexOf('1:a:0') - 1, ensured.indexOf('1:a:0') + 2), ['-map', '1:a:0', '-shortest']);
  assert.ok(ensured.includes('-c:a'));
  assert.throws(() => buildFfmpegArgs({ outputPath: 'o', filterGraph: 'G' }), /inputPath/);
});

test('parseAssemblerArgs parses flags and validates required ones', () => {
  const opts = parseAssemblerArgs([
    '--input', 'raw.mp4', '--output', 'out/final.mp4', '--duration=5.5', '--title', 'Hi: there',
    '--product', 'Vesper', '--snapshot-image', 'img:1', '--snapshot-video', 'vid:2',
    '--extra-file', 'a.png', '--extra-file', 'b.png', '--ensure-audio',
  ]);
  assert.equal(opts.inputPath, 'raw.mp4');
  assert.equal(opts.outputPath, 'out/final.mp4');
  assert.equal(opts.workDir, 'out');
  assert.equal(opts.manifestPath, join('out', 'manifest.json'));
  assert.equal(opts.durationSec, 5.5);
  assert.equal(opts.fps, 24);
  assert.equal(opts.title, 'Hi: there');
  assert.equal(opts.product, 'Vesper');
  assert.equal(opts.snapshotImage, 'img:1');
  assert.equal(opts.snapshotVideo, 'vid:2');
  assert.deepEqual(opts.extraFiles, ['a.png', 'b.png']);
  assert.equal(opts.ensureAudio, true);
  assert.equal(opts.normalizeAudio, true);

  const explicit = parseAssemblerArgs(['--input', 'i', '--output', 'o', '--work-dir', 'w', '--manifest', 'm.json']);
  assert.equal(explicit.workDir, 'w');
  assert.equal(explicit.manifestPath, 'm.json');
  assert.equal(explicit.durationSec, 6);

  assert.throws(() => parseAssemblerArgs(['--output', 'o']), /--input is required/);
  assert.throws(() => parseAssemblerArgs(['--input', 'i']), /--output is required/);
  assert.throws(() => parseAssemblerArgs(['--input', 'i', '--output', 'o', '--duration', '0']), /--duration/);
  assert.throws(() => parseAssemblerArgs(['--input', 'i', '--output', 'o', '--bogus']), /Unknown argument: --bogus/);
  assert.throws(() => parseAssemblerArgs(['--input']), /--input requires a value/);
});

test('probeMedia summarizes ffprobe JSON through an injected exec', async () => {
  const calls = [];
  const fake = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return {
      stdout: JSON.stringify({
        streams: [
          { codec_type: 'video', codec_name: 'h264', profile: 'High', width: 960, height: 960, pix_fmt: 'yuv420p', avg_frame_rate: '24/1', nb_frames: '240', duration: '10.000000' },
          { codec_type: 'audio', codec_name: 'aac', sample_rate: '24000', channels: 1, channel_layout: 'mono', duration: '10.0' },
        ],
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.000000', size: '2106793', bit_rate: '1685434' },
      }),
    };
  };
  const probe = await probeMedia('gen_raw.mp4', fake);
  assert.deepEqual(calls, [['ffprobe', '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', 'gen_raw.mp4']]);
  assert.deepEqual(probe, {
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration_sec: 10, size_bytes: 2106793, bit_rate: 1685434 },
    video: { codec: 'h264', profile: 'High', width: 960, height: 960, pix_fmt: 'yuv420p', fps: 24, nb_frames: 240, duration_sec: 10 },
    audio: { codec: 'aac', sample_rate_hz: 24000, channels: 1, channel_layout: 'mono', duration_sec: 10 },
  });
});

test('parseEbur128Summary reads integrated loudness, LRA and true peak', () => {
  const stderr = `[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -16.1 LUFS
    Threshold: -26.4 LUFS

  Loudness range:
    LRA:         7.0 LU

  True peak:
    Peak:       -1.6 dBFS`;
  assert.deepEqual(parseEbur128Summary(stderr), { integrated_lufs: -16.1, loudness_range_lu: 7, true_peak_dbfs: -1.6 });
});

test('computeSha256 hashes file bytes', async () => {
  await withTempDir(async (dir) => {
    const p = join(dir, 'f.bin');
    await writeFile(p, 'abc');
    assert.deepEqual(await computeSha256(p), {
      bytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    });
  });
});

test('assembleVideo renders a real 9:16 file, QA frames and a verifiable manifest', { timeout: 120_000 }, async () => {
  await withTempDir(async (dir) => {
    const input = join(dir, 'gen_raw.mp4');
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x320:rate=30:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', input,
    ]);
    const extra = join(dir, 'gen_image.png');
    await writeFile(extra, 'still-bytes');
    const callsJson = join(dir, 'calls.json');
    await writeFile(callsJson, JSON.stringify([
      { tool: 'media.generate_video', output: 'gen_raw.mp4', snapshot_id: 'vid-snap', status: 'success', error: null },
    ]));
    const output = join(dir, 'final_9x16.mp4');
    const workDir = join(dir, 'work');

    const { manifestPath, manifest } = await assembleVideo({
      inputPath: input,
      outputPath: output,
      workDir,
      durationSec: 6,
      product: 'Synthetic bottle',
      snapshotImage: 'img-snap',
      snapshotVideo: 'vid-snap',
      callsJsonPath: callsJson,
      extraFiles: [extra],
    });

    assert.equal(manifestPath, join(workDir, 'manifest.json'));
    assert.equal(manifest.status, 'ok');
    assert.deepEqual(manifest.errors, []);

    const probe = await probeMedia(output);
    assert.equal(probe.video.codec, 'h264');
    assert.equal(probe.video.width, 720);
    assert.equal(probe.video.height, 1280);
    assert.equal(probe.video.fps, 24);
    assert.equal(probe.video.pix_fmt, 'yuv420p');
    assert.equal(probe.audio.codec, 'aac');
    assert.equal(probe.audio.sample_rate_hz, 48000);

    for (const name of ['frame_start.png', 'frame_mid.png', 'frame_end.png']) {
      const st = await stat(join(workDir, name));
      assert.ok(st.size > 0, `${name} is empty`);
      const png = await readFile(join(workDir, name));
      assert.equal(png.subarray(1, 4).toString(), 'PNG');
      assert.equal(png.readUInt32BE(16), 720);
      assert.equal(png.readUInt32BE(20), 1280);
    }

    const onDisk = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.deepEqual(onDisk, manifest);
    assert.deepEqual(onDisk.snapshots, { image: 'img-snap', video: 'vid-snap' });
    assert.equal(onDisk.product, 'Synthetic bottle');
    assert.equal(onDisk.loudness_target.I, -16);
    assert.equal(onDisk.loudness_target.filter, 'loudnorm=I=-16:TP=-1.5:LRA=11');
    assert.ok(Math.abs(onDisk.loudness_measured.integrated_lufs - -16) <= 1.5, `measured ${onDisk.loudness_measured.integrated_lufs} LUFS`);
    assert.equal(onDisk.probe.output.video.width, 720);
    assert.equal(onDisk.probe.input.video.width, 320);
    assert.equal(onDisk.calls.media[0].snapshot_id, 'vid-snap');
    assert.deepEqual(onDisk.calls.assembler.map((c) => c.step), [
      'render', 'extract:frame_start.png', 'extract:frame_mid.png', 'extract:frame_end.png', 'loudness',
    ]);
    assert.ok(onDisk.calls.assembler.every((c) => c.status === 'ok' && c.command[0] === 'ffmpeg'));

    assert.deepEqual(onDisk.files.map((f) => [f.role, f.name]), [
      ['input', 'gen_raw.mp4'],
      ['output', 'final_9x16.mp4'],
      ['qa_frame', 'frame_start.png'],
      ['qa_frame', 'frame_mid.png'],
      ['qa_frame', 'frame_end.png'],
      ['extra', 'gen_image.png'],
    ]);
    for (const file of onDisk.files) {
      const bytes = await readFile(file.path);
      assert.equal(file.bytes, bytes.length, `${file.name} byte size`);
      assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'), `${file.name} sha256`);
    }
    const [start, mid, end] = onDisk.qa_frames.map((f) => f.time_sec);
    assert.equal(start, 0.2);
    assert.ok(mid > start && end > mid, `frame times ${start} ${mid} ${end}`);
  });
});

test('assembleVideo writes a failed manifest with the error log when ffmpeg fails', async () => {
  await withTempDir(async (dir) => {
    const input = join(dir, 'broken.mp4');
    await writeFile(input, 'not a video');
    await assert.rejects(
      assembleVideo({ inputPath: input, outputPath: join(dir, 'out.mp4'), workDir: dir }),
      (err) => err.manifestPath === join(dir, 'manifest.json'),
    );
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'failed');
    assert.equal(manifest.errors.length, 1);
    assert.equal(manifest.errors[0].step, 'assemble');
    assert.ok(manifest.errors[0].message.length > 0);
  });
});
