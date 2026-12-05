#!/usr/bin/env node
// Deterministic 9:16 product-video assembler for the Muse AI VM.
// Zero dependencies: Node 22+ built-ins plus ffmpeg/ffprobe on PATH.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const LOUDNESS_TARGET = Object.freeze({ I: -16, TP: -1.5, LRA: 11 });
export const LOUDNORM_FILTER = `loudnorm=I=${LOUDNESS_TARGET.I}:TP=${LOUDNESS_TARGET.TP}:LRA=${LOUDNESS_TARGET.LRA}`;
export const DEFAULT_FONT_PATH = '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf';
export const FRAME_NAMES = Object.freeze(['frame_start.png', 'frame_mid.png', 'frame_end.png']);

const DEFAULT_EXEC = (cmd, args) => execFileAsync(cmd, args, { maxBuffer: 64 * 1024 * 1024 });

// Escapes one value for an option inside -filter_complex. Two parse levels
// consume backslashes: the filter option parser (\ ' :) and the filtergraph
// parser (\ ' [ ] , ;).
function escapeFilterValue(value) {
  return String(value)
    .replace(/[\\':]/g, '\\$&')
    .replace(/[\\'[\],;]/g, '\\$&');
}

// Escapes title text for drawtext's `text=` option inside -filter_complex.
// drawtext itself (expansion=normal) consumes one more level: \ and %.
// Newlines become a real line feed, which drawtext renders as a line break.
export function escapeDrawtext(text) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const expansionEscaped = normalized.replace(/[\\%]/g, '\\$&');
  return escapeFilterValue(expansionEscaped);
}

export function buildFilterGraph({
  width = 720,
  height = 1280,
  fgWidth = 680,
  fgHeight = 960,
  fgYOffset = -40,
  blurSigma = 24,
  bgBrightness = -0.06,
  title = '',
  fontPath = DEFAULT_FONT_PATH,
  titleSize = 52,
  titleBottomMargin = 140,
} = {}) {
  const chains = [
    '[0:v]split=2[bg][fg]',
    `[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height}:(iw-${width})/2:(ih-${height})/2,` +
      `gblur=sigma=${blurSigma},eq=brightness=${bgBrightness},setsar=1[bgblur]`,
    `[fg]scale=${fgWidth}:${fgHeight}:force_original_aspect_ratio=decrease,setsar=1[fgfit]`,
  ];
  const overlay = `[bgblur][fgfit]overlay=x=(W-w)/2:y=(H-h)/2+(${fgYOffset})`;
  const cleanTitle = String(title ?? '').trim();
  if (cleanTitle) {
    const drawtextOpts = [];
    if (fontPath && existsSync(fontPath)) drawtextOpts.push(`fontfile=${escapeFilterValue(fontPath)}`);
    drawtextOpts.push(
      `text=${escapeDrawtext(cleanTitle)}`,
      `fontsize=${titleSize}`,
      'fontcolor=white',
      'box=1',
      'boxcolor=black@0.45',
      'boxborderw=20',
      'x=(w-text_w)/2',
      `y=h-${titleBottomMargin}-text_h`,
    );
    chains.push(`${overlay}[comp]`, `[comp]drawtext=${drawtextOpts.join(':')}[vout]`);
  } else {
    chains.push(`${overlay}[vout]`);
  }
  return chains.join(';');
}

export function buildFfmpegArgs({
  inputPath,
  outputPath,
  durationSec = 6,
  fps = 24,
  hasAudio = true,
  normalizeAudio = true,
  ensureAudio = false,
  filterGraph,
} = {}) {
  if (!inputPath) throw new Error('buildFfmpegArgs: inputPath is required');
  if (!outputPath) throw new Error('buildFfmpegArgs: outputPath is required');
  if (!filterGraph) throw new Error('buildFfmpegArgs: filterGraph is required');
  const duration = String(durationSec);
  const args = ['-y', '-i', inputPath];
  const silentTrack = !hasAudio && ensureAudio;
  if (silentTrack) {
    args.push('-f', 'lavfi', '-t', duration, '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  }
  args.push('-t', duration, '-filter_complex', filterGraph, '-map', '[vout]');
  if (hasAudio) {
    args.push('-map', '0:a:0');
    if (normalizeAudio) args.push('-af', LOUDNORM_FILTER);
  } else if (silentTrack) {
    args.push('-map', '1:a:0', '-shortest');
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(fps));
  if (hasAudio || silentTrack) args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000');
  else args.push('-an');
  args.push('-movflags', '+faststart', outputPath);
  return args;
}

const VALUE_FLAGS = {
  '--input': 'inputPath',
  '--output': 'outputPath',
  '--work-dir': 'workDir',
  '--duration': 'durationSec',
  '--fps': 'fps',
  '--title': 'title',
  '--product': 'product',
  '--manifest': 'manifestPath',
  '--snapshot-image': 'snapshotImage',
  '--snapshot-video': 'snapshotVideo',
  '--calls-json': 'callsJsonPath',
  '--font': 'fontPath',
};
const BOOLEAN_FLAGS = {
  '--ensure-audio': ['ensureAudio', true],
  '--no-normalize': ['normalizeAudio', false],
  '--help': ['help', true],
  '-h': ['help', true],
};

export const USAGE = `Usage: assemble_9x16.mjs --input <raw.mp4> --output <final_9x16.mp4> --work-dir <dir>
  [--duration 6] [--fps 24] [--title "<text>"] [--product "<name>"]
  [--manifest <manifest.json>] [--snapshot-image <id>] [--snapshot-video <id>]
  [--calls-json <calls.json>] [--extra-file <path>]... [--font <ttf>]
  [--ensure-audio] [--no-normalize]`;

export function parseAssemblerArgs(argv) {
  const opts = {
    inputPath: undefined,
    outputPath: undefined,
    workDir: undefined,
    durationSec: 6,
    fps: 24,
    title: '',
    product: '',
    manifestPath: undefined,
    snapshotImage: undefined,
    snapshotVideo: undefined,
    callsJsonPath: undefined,
    fontPath: DEFAULT_FONT_PATH,
    extraFiles: [],
    ensureAudio: false,
    normalizeAudio: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    let flag = argv[i];
    let inline;
    const eq = flag.indexOf('=');
    if (flag.startsWith('--') && eq > 0) {
      inline = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (flag in BOOLEAN_FLAGS) {
      if (inline !== undefined) throw new Error(`${flag} takes no value`);
      const [key, value] = BOOLEAN_FLAGS[flag];
      opts[key] = value;
      continue;
    }
    if (!(flag in VALUE_FLAGS) && flag !== '--extra-file') throw new Error(`Unknown argument: ${flag}`);
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      value = argv[++i];
    }
    if (flag === '--extra-file') opts.extraFiles.push(value);
    else opts[VALUE_FLAGS[flag]] = value;
  }
  if (opts.help) return opts;
  if (!opts.inputPath) throw new Error('--input is required');
  if (!opts.outputPath) throw new Error('--output is required');
  for (const key of ['durationSec', 'fps']) {
    const n = Number(opts[key]);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${key === 'fps' ? 'fps' : 'duration'} must be a positive number`);
    opts[key] = n;
  }
  opts.workDir ??= dirname(opts.outputPath);
  opts.manifestPath ??= join(opts.workDir, 'manifest.json');
  return opts;
}

function parseRate(rate) {
  if (!rate || rate === '0/0') return null;
  const [num, den] = String(rate).split('/').map(Number);
  if (!den) return Number.isFinite(num) ? num : null;
  return Math.round((num / den) * 1000) / 1000;
}

function toNumber(value) {
  if (value === undefined || value === null || value === 'N/A') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export async function probeMedia(filePath, execFileFn = DEFAULT_EXEC) {
  const { stdout } = await execFileFn('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath,
  ]);
  const data = JSON.parse(stdout);
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const fmt = data.format ?? {};
  return {
    format: {
      format_name: fmt.format_name ?? null,
      duration_sec: toNumber(fmt.duration),
      size_bytes: toNumber(fmt.size),
      bit_rate: toNumber(fmt.bit_rate),
    },
    video: v
      ? {
          codec: v.codec_name ?? null,
          profile: v.profile ?? null,
          width: v.width ?? null,
          height: v.height ?? null,
          pix_fmt: v.pix_fmt ?? null,
          fps: parseRate(v.avg_frame_rate) ?? parseRate(v.r_frame_rate),
          nb_frames: toNumber(v.nb_frames),
          duration_sec: toNumber(v.duration),
        }
      : null,
    audio: a
      ? {
          codec: a.codec_name ?? null,
          sample_rate_hz: toNumber(a.sample_rate),
          channels: a.channels ?? null,
          channel_layout: a.channel_layout ?? null,
          duration_sec: toNumber(a.duration),
        }
      : null,
  };
}

export async function computeSha256(filePath) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function hasFilter(name, execFileFn) {
  const { stdout } = await execFileFn('ffmpeg', ['-hide_banner', '-filters']);
  return new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(stdout);
}

// Parses the summary block that ffmpeg's ebur128 filter prints to stderr.
export function parseEbur128Summary(stderr) {
  const summary = String(stderr).slice(String(stderr).lastIndexOf('Summary:'));
  const pick = (re) => {
    const m = summary.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    integrated_lufs: pick(/I:\s+(-?[\d.]+) LUFS/),
    loudness_range_lu: pick(/LRA:\s+(-?[\d.]+) LU/),
    true_peak_dbfs: pick(/Peak:\s+(-?[\d.]+) dBFS/),
  };
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

async function fileRecord(role, filePath) {
  const { bytes, sha256 } = await computeSha256(filePath);
  return { role, name: basename(filePath), path: filePath, bytes, sha256 };
}

export async function assembleVideo(options) {
  const execFileFn = options.execFileFn ?? DEFAULT_EXEC;
  const inputPath = resolve(options.inputPath);
  const outputPath = resolve(options.outputPath);
  const workDir = resolve(options.workDir ?? dirname(outputPath));
  const manifestPath = resolve(options.manifestPath ?? join(workDir, 'manifest.json'));
  const durationSec = Number(options.durationSec ?? 6);
  const fps = Number(options.fps ?? 24);
  const title = String(options.title ?? '').trim();
  const normalizeAudio = options.normalizeAudio ?? true;
  const ensureAudio = options.ensureAudio ?? false;
  const fontPath = options.fontPath ?? DEFAULT_FONT_PATH;

  const steps = [];
  const errors = [];
  const run = async (step, cmd, args) => {
    const record = { step, command: [cmd, ...args], status: 'ok', exit_code: 0 };
    steps.push(record);
    try {
      return await execFileFn(cmd, args);
    } catch (err) {
      record.status = 'error';
      record.exit_code = typeof err.code === 'number' ? err.code : null;
      const detail = String(err.stderr || err.message).trim().split('\n').slice(-5).join('\n');
      errors.push({ step, message: detail });
      throw err;
    }
  };

  const manifest = {
    schema: 'muse-bridge/product-video-manifest@1',
    status: 'failed',
    product: options.product || null,
    title: title || null,
    snapshots: {
      image: options.snapshotImage ?? null,
      video: options.snapshotVideo ?? null,
    },
    loudness_target: { ...LOUDNESS_TARGET, filter: LOUDNORM_FILTER },
    render: { width: 720, height: 1280, fps, requested_duration_sec: durationSec },
    calls: { assembler: steps, media: [] },
    errors,
    files: [],
  };

  const writeManifest = async () => {
    await mkdir(dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify(sortKeys(manifest), null, 2)}\n`);
  };

  try {
    await mkdir(workDir, { recursive: true });
    await mkdir(dirname(outputPath), { recursive: true });
    if (options.callsJsonPath) {
      const media = JSON.parse(await readFile(resolve(options.callsJsonPath), 'utf8'));
      if (!Array.isArray(media)) throw new Error('--calls-json must contain a JSON array of call records');
      manifest.calls.media = media;
      for (const call of media) {
        if (call && (call.error || call.status === 'error')) {
          errors.push({ step: `media:${call.tool ?? 'unknown'}`, message: String(call.error ?? 'error') });
        }
      }
    }

    const inputProbe = await probeMedia(inputPath, execFileFn);
    if (!inputProbe.video) throw new Error(`Input has no video stream: ${inputPath}`);
    if (title && !(await hasFilter('drawtext', execFileFn))) {
      throw new Error('Title overlay requested but this ffmpeg build has no drawtext filter');
    }
    const hasAudio = inputProbe.audio !== null;
    const filterGraph = buildFilterGraph({ title, fontPath });
    const ffmpegArgs = buildFfmpegArgs({
      inputPath, outputPath, durationSec, fps, hasAudio, normalizeAudio, ensureAudio, filterGraph,
    });
    manifest.render.filter_graph = filterGraph;
    manifest.render.audio_source = hasAudio ? 'input' : ensureAudio ? 'silent' : 'none';
    manifest.render.audio_normalized = hasAudio && normalizeAudio;
    await run('render', 'ffmpeg', ['-hide_banner', '-loglevel', 'error', ...ffmpegArgs]);

    const outputProbe = await probeMedia(outputPath, execFileFn);
    const outDuration = outputProbe.video?.duration_sec ?? outputProbe.format.duration_sec ?? durationSec;
    const frameTimes = [0.2, outDuration / 2, Math.max(0, outDuration - 0.2)].map(
      (t) => Math.round(Math.min(t, outDuration) * 1000) / 1000,
    );
    const frames = [];
    for (let i = 0; i < FRAME_NAMES.length; i += 1) {
      const framePath = join(workDir, FRAME_NAMES[i]);
      await run(`extract:${FRAME_NAMES[i]}`, 'ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(frameTimes[i]), '-i', outputPath,
        '-frames:v', '1', '-update', '1', framePath,
      ]);
      frames.push({ ...(await fileRecord('qa_frame', framePath)), time_sec: frameTimes[i] });
    }

    let loudness = null;
    if (outputProbe.audio) {
      const { stderr } = await run('loudness', 'ffmpeg', [
        '-hide_banner', '-nostats', '-i', outputPath, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-',
      ]);
      loudness = parseEbur128Summary(stderr);
    }

    manifest.probe = { input: inputProbe, output: outputProbe };
    manifest.loudness_measured = loudness;
    manifest.qa_frames = frames.map(({ name, time_sec }) => ({ name, time_sec }));
    manifest.files = [
      await fileRecord('input', inputPath),
      await fileRecord('output', outputPath),
      ...frames.map(({ time_sec, ...rest }) => rest),
    ];
    for (const extra of options.extraFiles ?? []) manifest.files.push(await fileRecord('extra', resolve(extra)));
    manifest.status = 'ok';
  } catch (err) {
    if (!errors.some((e) => e.message === err.message) && !steps.some((s) => s.status === 'error')) {
      errors.push({ step: 'assemble', message: err.message });
    }
    await writeManifest();
    err.manifestPath = manifestPath;
    throw err;
  }
  await writeManifest();
  return { manifestPath, manifest: sortKeys(manifest) };
}

async function main(argv) {
  let opts;
  try {
    opts = parseAssemblerArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const { manifestPath, manifest } = await assembleVideo(opts);
    const out = manifest.files.find((f) => f.role === 'output');
    process.stdout.write(`${JSON.stringify({
      status: manifest.status,
      manifest: manifestPath,
      output: out.path,
      sha256: out.sha256,
      bytes: out.bytes,
      video: manifest.probe.output.video,
      audio: manifest.probe.output.audio,
      loudness: manifest.loudness_measured,
      qa_frames: manifest.files.filter((f) => f.role === 'qa_frame').map((f) => f.path),
    }, null, 2)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`assemble_9x16 failed: ${err.message}\n`);
    if (err.manifestPath) process.stderr.write(`manifest with error log: ${err.manifestPath}\n`);
    return 1;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  process.exitCode = await main(process.argv.slice(2));
}
