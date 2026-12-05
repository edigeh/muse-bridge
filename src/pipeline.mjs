// Pure product-video job state machine and Muse prompt builder. No I/O.

export const STEPS = Object.freeze([
  'connect', 'upload_asset', 'generate_image', 'iterate_image',
  'generate_video', 'iterate_video', 'edit_vm_9x16', 'download_verify',
]);

export const LIVE_LIMITS = Object.freeze({
  maxImageCallsPerMessage: 4,
  maxSuccessfulVideosPerMessage: 6,
  observedNativeVideoSeconds: 10,
  resume_from_snapshot_id: true,
  style_preset: ['product_try_on', 'product_try_on_head_and_shoulders'],
  ffmpeg: '8.1.2',
});

export const SKILL_PATH = '~/workspace/custom-skills/product-video/SKILL.md';
export const ASSEMBLER_PATH = '~/workspace/custom-skills/product-video/assemble_9x16.mjs';

// Each step's prerequisite. Optional iterate_* steps sit between their generation step and the next stage.
const REQUIRES = Object.freeze({
  upload_asset: 'connect',
  generate_image: 'upload_asset',
  iterate_image: 'generate_image',
  generate_video: 'generate_image',
  iterate_video: 'generate_video',
  edit_vm_9x16: 'generate_video',
  download_verify: 'edit_vm_9x16',
});

const OUTPUT_NAMES = Object.freeze({
  generate_image: 'gen_image',
  iterate_image: 'refined_image',
  generate_video: 'gen_raw',
  iterate_video: 'refined_video',
});

export function normalizeOutputDir(outputDir) {
  if (typeof outputDir !== 'string' || !outputDir.trim()) throw new Error('outputDir is required');
  const dir = outputDir.trim().replace(/\/+$/, '');
  if (dir.startsWith('~') || dir.includes('$')) {
    throw new Error('outputDir must be home-relative without ~ or $VAR expansion');
  }
  if (dir.startsWith('/')) throw new Error('outputDir must be home-relative, not absolute');
  if (dir.split('/').some((part) => part === '..' || part === '')) {
    throw new Error('outputDir must not contain empty or .. segments');
  }
  return dir;
}

export function createJobState({ outputDir, product, title, durationSec = 6, dryRun = false } = {}) {
  if (typeof product !== 'string' || !product.trim()) throw new Error('product is required');
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 60) {
    throw new Error('durationSec must be a number in (0, 60]');
  }
  return {
    outputDir: normalizeOutputDir(outputDir),
    product: product.trim(),
    title: typeof title === 'string' && title.trim() ? title.trim() : product.trim(),
    durationSec: duration,
    dryRun: Boolean(dryRun),
    active: null,
    done: {},
    failure: null,
  };
}

function blockReason(state, action) {
  const type = action?.type;
  const step = action?.step;
  if (type === 'STEP_SUCCEEDED' || type === 'STEP_FAILED') {
    return state.active && step === state.active ? null : 'Only the active step can finish';
  }
  if (state.active) return `Wait for ${state.active}`;
  if (type === 'RESET_JOB') return null;
  if (type !== 'STEP_STARTED' || !STEPS.includes(step)) return 'Unknown action';
  if (state.done[step]) return `${step} already completed`;
  const index = STEPS.indexOf(step);
  if (STEPS.slice(index + 1).some((later) => state.done[later])) return `Job has passed ${step}`;
  const required = REQUIRES[step];
  if (required && !state.done[required]) return `Complete ${required} first`;
  if (step.startsWith('iterate_') && !state.done[required].snapshot_id) {
    return `Missing ${required} snapshot_id for ${step}`;
  }
  return null;
}

export function legalActions(state) {
  const actions = [{ type: 'RESET_JOB' }, ...STEPS.map((step) => ({ type: 'STEP_STARTED', step }))];
  if (state.active) {
    actions.push({ type: 'STEP_SUCCEEDED', step: state.active }, { type: 'STEP_FAILED', step: state.active });
  }
  return actions.filter((action) => !blockReason(state, action));
}

export function reduceJobState(state, action) {
  const reason = blockReason(state, action);
  if (reason) throw new Error(`Illegal transition ${action?.type ?? '?'}${action?.step ? ` ${action.step}` : ''}: ${reason}`);
  switch (action.type) {
    case 'RESET_JOB':
      return createJobState({ ...state, outputDir: action.outputDir ?? state.outputDir });
    case 'STEP_STARTED':
      return { ...state, active: action.step, failure: null };
    case 'STEP_FAILED':
      return { ...state, active: null, failure: { step: action.step, reason: String(action.reason ?? 'failed') } };
    case 'STEP_SUCCEEDED':
      return {
        ...state,
        active: null,
        failure: null,
        done: { ...state.done, [action.step]: { ...(action.result ?? {}) } },
      };
    default:
      throw new Error('Unknown action');
  }
}

function latestVideoName(state) {
  return state.done.iterate_video ? OUTPUT_NAMES.iterate_video : OUTPUT_NAMES.generate_video;
}

function latestImageName(state) {
  return state.done.iterate_image ? OUTPUT_NAMES.iterate_image : OUTPUT_NAMES.generate_image;
}

export function buildStepPrompt(step, state) {
  const dir = state.outputDir;
  const skillLine = `Read ${SKILL_PATH} first and follow it exactly.`;

  if (step === 'edit_vm_9x16') {
    const input = `${dir}/${latestVideoName(state)}.mp4`;
    const command = [
      'node', ASSEMBLER_PATH,
      '--input', `~/${input}`,
      '--output', `~/${dir}/final_9x16.mp4`,
      '--duration', String(state.durationSec),
      '--title', JSON.stringify(state.title),
    ].join(' ');
    return `${skillLine} Assemble the 9:16 product video for ${JSON.stringify(state.product)} in ~/${dir}. `
      + `Run: ${command}. It must write ~/${dir}/final_9x16.mp4 (720x1280, ${state.durationSec} s, 24 fps, H.264 yuv420p, AAC 48 kHz loudnorm -16 LUFS), `
      + `frame_start.png, frame_mid.png, frame_end.png and ~/${dir}/manifest.json with SHA-256 digests. `
      + 'Inspect the three frames for headroom above the product top, a visible base margin, a legible label and a clean title overlay. '
      + 'Reply only with JSON {"sha256":"<64 hex digits of final_9x16.mp4>","manifest":"manifest.json","qa_ok":true}.';
  }

  if (!OUTPUT_NAMES[step]) throw new Error(`No Muse prompt for step ${step}`);
  const image = step.endsWith('_image');
  const refine = step.startsWith('iterate_');
  const name = OUTPUT_NAMES[step];
  const text = (refine ? 'Refine the previous result. ' : '')
    + (image
      ? `Make a studio hero shot of the referenced ${state.product} product.`
      : `Make one slow studio camera move around the ${state.product} product hero shot.`)
    + ' Preserve the label, colours and proportions. Keep the complete product centered with clear vertical margins above its top and below its base throughout.';
  const args = { prompt: [], output_dir: dir, name };
  if (refine) {
    const source = REQUIRES[step];
    const snapshot = state.done[source]?.snapshot_id;
    if (!snapshot) throw new Error(`Missing ${source} snapshot_id for ${step}`);
    args.prompt.push({ kind: 'text', value: text });
    args.resume_from_snapshot_id = snapshot;
  } else {
    const reference = image ? 'sample_product.png' : `${latestImageName(state)}.png`;
    args.prompt.push({ kind: 'image', value: `${dir}/${reference}` }, { kind: 'text', value: text });
  }
  if (image) args.output_format = 'png';
  const tool = image ? 'media.generate_image' : 'media.generate_video';
  return `${skillLine} Call ${tool} exactly once with ${JSON.stringify(args)}. `
    + `Ensure the result is saved at ~/${dir}/${name}.${image ? 'png' : 'mp4'}. `
    + 'On success reply only with JSON {"snapshot_id":"<returned snapshot_id>","saved":true}. Use null if the tool supplied no snapshot.';
}

export function parseJsonReply(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return text;
  if (typeof text !== 'string' || !text.trim()) throw new Error('Empty assistant reply');
  const tryParse = (candidate) => {
    try {
      const value = JSON.parse(candidate);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  };
  const direct = tryParse(text.trim());
  if (direct) return direct;
  for (const match of text.matchAll(/```(?:json|JSON)?\s*\n?([\s\S]*?)```/g)) {
    const fenced = tryParse(match[1].trim());
    if (fenced) return fenced;
  }
  // Scan balanced brace spans in prose, respecting string literals.
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const found = tryParse(text.slice(start, i + 1));
          if (found) return found;
          break;
        }
      }
    }
  }
  throw new Error('No JSON object found in assistant reply');
}
