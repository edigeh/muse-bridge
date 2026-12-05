// Credential resolution (explicit, env vars, credentials command, custom minter) and secret redaction.
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const DEFAULT_APP_ID = 'hatch-web';
const REDACTED = '[REDACTED]';
const SECRET_KEY = /token|cookie|secret|authorization|auth_token|notary_token/i;
const SECRET_QUERY = /(\b(?:auth_token|notary_token)=)[^&#\s"'<>]*/gi;
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;

function redactString(text) {
  return text.replace(SECRET_QUERY, `$1${REDACTED}`).replace(BEARER, `$1${REDACTED}`).replace(JWT, REDACTED);
}

export function sanitizeUrl(url) {
  return String(url ?? '').replace(SECRET_QUERY, `$1${REDACTED}`);
}

export function redactSecrets(input) {
  const seen = new WeakSet();
  const walk = (value) => {
    if (typeof value === 'string') return redactString(value);
    if (value === null || typeof value !== 'object') return value;
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return value;
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (value instanceof Error) {
      return { name: value.name, message: redactString(String(value.message)) };
    }
    if (Array.isArray(value)) return value.map(walk);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? (item == null ? item : REDACTED) : walk(item);
    }
    return out;
  };
  return walk(input);
}

// Secrets stay readable as properties but are skipped by JSON.stringify, spreads and console.log.
function withHiddenSecrets(fields, { token, notaryToken }) {
  const creds = { ...fields };
  Object.defineProperty(creds, 'token', { value: token, enumerable: false });
  Object.defineProperty(creds, 'notaryToken', { value: notaryToken ?? null, enumerable: false });
  return creds;
}

// Browser-side credential script. It runs on https://muse.ai in a signed-in browser (DevTools console,
// Playwright/Puppeteer page.evaluate, a userscript...) and resolves to { vmId, vmName, endpointUrl, token, notaryToken, ... }.
export function browserCredentialExpression({ wakeIfNeeded = true } = {}) {
  return `(async () => {
    if (location.origin !== 'https://muse.ai') throw new Error('Open https://muse.ai and sign in first');
    const post = (path, body) => fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const sRes = await fetch('/api/session', { credentials: 'same-origin', cache: 'no-store' });
    if (!sRes.ok) throw new Error('GET /api/session failed: ' + sRes.status);
    const sess = await sRes.json();
    const vmId = sess.vm_id || sess.default_vm_id || sess.cvm_eligibility?.defaultVm?.vmId || sess.vms?.[0]?.vm_id;
    const vmName = sess.vm_name || sess.cvm_eligibility?.defaultVm?.vmName || vmId;
    const endpointUrl = sess.endpoint_url || (vmId ? 'wss://' + vmId + '.metaaivm.com/' : null);
    if (!vmId || !endpointUrl) throw new Error('No VM assigned in /api/session');

    let wakeStatus = null;
    if (${wakeIfNeeded ? 'true' : 'false'} && sess.vm_state && sess.vm_state !== 'RUNNING') {
      try {
        const wRes = await post('/api/hatch/vm/wake', { vm_id: vmId, retry_count: 0 });
        wakeStatus = wRes.status;
      } catch { wakeStatus = 'error'; }
    }

    const tRes = await post('/api/hatch/token', { vmAddress: endpointUrl, vmName });
    if (!tRes.ok) throw new Error('POST /api/hatch/token failed: ' + tRes.status);
    const tJson = await tRes.json();

    let notaryToken = tJson.notary_token || null;
    if (!notaryToken) {
      try {
        const nRes = await post('/api/hatch/noise-notary-token', { vmName });
        if (nRes.ok) {
          const nJson = await nRes.json();
          notaryToken = nJson.notaryToken || nJson.notary_token || null;
        }
      } catch {}
    }

    return {
      vmId,
      vmName,
      vmType: sess.vm_type || 'unknown',
      vmState: sess.vm_state || 'unknown',
      endpointUrl,
      wakeStatus,
      token: tJson.token || null,
      notaryToken,
    };
  })()`;
}

// DevTools console snippet: prints shell `export` lines for the env-var credential path.
export function browserConsoleSnippet({ wakeIfNeeded = true } = {}) {
  return `${browserCredentialExpression({ wakeIfNeeded })}.then((c) => {
  const q = (v) => "'" + String(v).replaceAll("'", "'\\\\''") + "'";
  const lines = ['export MUSE_VM_ID=' + q(c.vmId), 'export MUSE_AUTH_TOKEN=' + q(c.token)];
  if (c.notaryToken) lines.push('export MUSE_NOTARY_TOKEN=' + q(c.notaryToken));
  console.log(lines.join('\\n'));
});`;
}

const pick = (obj, ...keys) => keys.map((key) => obj?.[key]).find((value) => value != null && value !== '');

// Runs MUSE_CREDENTIALS_COMMAND and reads one JSON object from its stdout. The command runs on every
// (re)connect, so it can refresh expired tokens from any source: a browser automation, a vault, a file.
export async function credentialsFromCommand(command, { timeoutMs = 60000, execFn } = {}) {
  const run = execFn ?? promisify(exec);
  let stdout;
  try {
    ({ stdout } = await run(command, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true }));
  } catch (error) {
    // stderr and stdout may carry tokens, so only the exit reason is reported.
    const reason = error?.killed ? 'timed out' : `exit ${error?.code ?? 'error'}`;
    throw new Error(`MUSE_CREDENTIALS_COMMAND failed (${reason})`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(stdout));
  } catch {
    throw new Error('MUSE_CREDENTIALS_COMMAND must print one JSON object on stdout');
  }
  const vmId = pick(parsed, 'vmId', 'vm_id');
  const token = pick(parsed, 'token', 'authToken', 'auth_token');
  if (!vmId || !token) throw new Error('MUSE_CREDENTIALS_COMMAND output needs vmId and token');
  return withHiddenSecrets({
    vmId,
    vmName: pick(parsed, 'vmName', 'vm_name') ?? vmId,
    vmType: pick(parsed, 'vmType', 'vm_type') ?? 'unknown',
    vmState: pick(parsed, 'vmState', 'vm_state') ?? 'unknown',
    endpointUrl: pick(parsed, 'endpointUrl', 'endpoint_url') ?? null,
    wakeStatus: null,
    appId: pick(parsed, 'appId', 'app_id') ?? DEFAULT_APP_ID,
    mintMs: null,
  }, { token, notaryToken: pick(parsed, 'notaryToken', 'notary_token') ?? null });
}

export const MISSING_CREDENTIALS_MESSAGE = 'No Muse credentials found. Set MUSE_VM_ID and MUSE_AUTH_TOKEN '
  + '(optionally MUSE_NOTARY_TOKEN), or set MUSE_CREDENTIALS_COMMAND to a command that prints '
  + '{"vmId","token","notaryToken"} as JSON. Run `muse-bridge credentials-script` for a browser snippet that '
  + 'reads them from a signed-in muse.ai tab.';

export async function resolveCredentials({
  credentials,
  env = process.env,
  wakeIfNeeded = true,
  mintFn,
  commandFn = credentialsFromCommand,
} = {}) {
  if (credentials) {
    if (!credentials.vmId || !credentials.token) throw new Error('Explicit credentials require vmId and token');
    const publicFields = Object.fromEntries(Object.entries(credentials).filter(([key]) => !SECRET_KEY.test(key)));
    return withHiddenSecrets({
      vmName: credentials.vmId,
      vmType: 'unknown',
      vmState: 'unknown',
      endpointUrl: null,
      wakeStatus: null,
      mintMs: null,
      ...publicFields,
      appId: credentials.appId || DEFAULT_APP_ID,
    }, credentials);
  }
  if (env?.MUSE_VM_ID && env?.MUSE_AUTH_TOKEN) {
    return withHiddenSecrets({
      vmId: env.MUSE_VM_ID,
      vmName: env.MUSE_VM_ID,
      vmType: 'unknown',
      vmState: 'unknown',
      endpointUrl: null,
      wakeStatus: null,
      appId: env.MUSE_APP_ID || DEFAULT_APP_ID,
      mintMs: null,
    }, { token: env.MUSE_AUTH_TOKEN, notaryToken: env.MUSE_NOTARY_TOKEN || null });
  }
  if (env?.MUSE_CREDENTIALS_COMMAND) return commandFn(env.MUSE_CREDENTIALS_COMMAND);
  if (mintFn) return mintFn({ wakeIfNeeded });
  throw new Error(MISSING_CREDENTIALS_MESSAGE);
}
