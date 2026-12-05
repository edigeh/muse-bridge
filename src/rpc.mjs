// Live Noise_XX_25519_AESGCM_SHA256 WebSocket RPC client for a Muse AI (Hatch) VM.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { NoiseInitiator, buildHandshakePayload } from './noise.mjs';
import { FrameReassembler, decode, encode, fragmentServiceRequest } from './protobuf.mjs';
import { redactSecrets, resolveCredentials } from './auth.mjs';
import { createReplyTracker } from './reply_matcher.mjs';

export const GATEWAY_HOST = 'hatch.metaaivm.com';
export const GATEWAY_PATH = '/v1/noise';
export const DEFAULT_APP_ID = 'hatch-web';

const WS_OPEN = 1;
const RESET_CANCEL = { code: 0, reason: 'Client finished listening' };

const safeError = (error) => new Error(redactSecrets(String(error?.message ?? error)));

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function encodeBody(body, headers) {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (!headers.some((h) => h.key.toLowerCase() === 'content-type')) {
    headers.push({ key: 'Content-Type', value: 'application/json' });
  }
  return Buffer.from(JSON.stringify(body), 'utf8');
}

const headerMap = (headers) => Object.fromEntries((headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));

export class MuseRpcClient {
  #creds;
  #WebSocketImpl;
  #gatewayHost;
  #gatewayPath;
  #ws = null;
  #transport = null;
  #reassembler = new FrameReassembler();
  #nextStreamId = 1n;
  #streams = new Map();
  #closed = false;
  #handshakeMs = 0;

  constructor(creds, { WebSocketImpl = globalThis.WebSocket, gatewayHost = GATEWAY_HOST, gatewayPath = GATEWAY_PATH } = {}) {
    if (!creds?.vmId || !creds?.token) throw new Error('MuseRpcClient requires credentials with vmId and token');
    if (typeof WebSocketImpl !== 'function') throw new Error('No WebSocket implementation is available');
    this.#creds = Object.freeze({
      vmId: creds.vmId,
      token: creds.token,
      notaryToken: creds.notaryToken ?? null,
      appId: creds.appId || DEFAULT_APP_ID,
    });
    this.#WebSocketImpl = WebSocketImpl;
    this.#gatewayHost = gatewayHost;
    this.#gatewayPath = gatewayPath;
  }

  get connected() {
    return !this.#closed && this.#transport !== null && this.#ws?.readyState === WS_OPEN;
  }

  get handshakeMs() {
    return this.#handshakeMs;
  }

  get vmId() {
    return this.#creds.vmId;
  }

  #buildUrl() {
    const params = new URLSearchParams({ vm_id: this.#creds.vmId, auth_token: this.#creds.token });
    if (this.#creds.notaryToken) params.set('notary_token', this.#creds.notaryToken);
    params.set('app_id', this.#creds.appId);
    params.set('app_version', '2');
    params.set('request_id', randomUUID());
    return `wss://${this.#gatewayHost}${this.#gatewayPath}?${params}`;
  }

  async connect(timeoutMs = 15000) {
    if (this.#ws) throw new Error('MuseRpcClient.connect may be called once per client');
    const started = Date.now();
    let ws;
    try {
      ws = new this.#WebSocketImpl(this.#buildUrl());
    } catch (error) {
      throw safeError(error);
    }
    ws.binaryType = 'arraybuffer';
    this.#ws = ws;

    let msg2;
    let msg2Payload;
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`WebSocket open timed out after ${timeoutMs}ms`)), timeoutMs);
        ws.onopen = () => { clearTimeout(timer); resolve(); };
        ws.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error during open')); };
        ws.onclose = (ev) => { clearTimeout(timer); reject(new Error(`WebSocket closed before open (code=${ev?.code})`)); };
      });

      const initiator = new NoiseInitiator();
      msg2 = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Noise message 2 timed out')), timeoutMs);
        ws.onmessage = (ev) => {
          clearTimeout(timer);
          const bytes = toBuffer(ev.data);
          if (bytes) resolve(bytes);
          else reject(new Error(`Unexpected non-binary handshake frame (${typeof ev.data})`));
        };
        ws.onclose = (ev) => { clearTimeout(timer); reject(new Error(`WebSocket closed during Noise handshake (code=${ev?.code})`)); };
        ws.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket error during Noise handshake')); };
        ws.send(initiator.first(buildHandshakePayload()));
      });
      msg2Payload = initiator.second(msg2);
      ws.send(initiator.third());
      this.#transport = initiator.split();
      this.#handshakeMs = Date.now() - started;
    } catch (error) {
      this.close();
      throw safeError(error);
    }

    ws.onmessage = (ev) => this.#onMessage(ev);
    ws.onclose = (ev) => this.#fail(new Error(`WebSocket closed (code=${ev?.code})`));
    ws.onerror = () => this.#fail(new Error('WebSocket transport error'));
    return { handshakeMs: this.#handshakeMs, msg2Bytes: msg2.length, msg2PayloadBytes: msg2Payload.length };
  }

  #onMessage(ev) {
    const bytes = toBuffer(ev.data);
    if (!bytes || !this.#transport) return;
    try {
      const assembled = this.#reassembler.push(this.#transport.receive(bytes));
      if (!assembled) return;
      const { payload } = decode('ServiceResponse', assembled);
      if (!payload?.length) return;
      const frame = decode('ServiceFrame', payload);
      const stream = this.#streams.get(frame.stream_id);
      if (!stream) return;
      if (frame.response) stream.onResponse(frame.response);
      else if (frame.body_chunk) stream.onBodyChunk(frame.body_chunk);
      else if (frame.reset) stream.onReset(frame.reset);
    } catch (error) {
      this.#fail(error);
    }
  }

  #fail(error) {
    if (this.#closed) return;
    this.close(safeError(error));
  }

  close(reason = new Error('Client closed')) {
    this.#closed = true;
    this.#transport = null;
    const ws = this.#ws;
    if (ws) {
      ws.onmessage = ws.onclose = ws.onerror = ws.onopen = null;
      try { ws.close(); } catch {}
    }
    // Each stream handler removes itself from the map when it settles.
    for (const stream of [...this.#streams.values()]) stream.onError(reason);
    this.#streams.clear();
  }

  #sendFrame(service, frame) {
    if (!this.connected) throw new Error('MuseRpcClient is not connected');
    for (const transportFrame of fragmentServiceRequest(service, encode('ServiceFrame', frame))) {
      this.#ws.send(this.#transport.send(transportFrame));
    }
  }

  #cancelStream(service, streamId) {
    if (!this.connected) return;
    try { this.#sendFrame(service, { stream_id: streamId, reset: RESET_CANCEL }); } catch {}
  }

  #baseHeaders(extra) {
    return [{ key: 'x-app-id', value: this.#creds.appId }, ...extra];
  }

  request(verb, path, { body = null, headers = [], service = 'daemon', binary = false, timeoutMs = 30000 } = {}) {
    const streamId = this.#nextStreamId++;
    const reqHeaders = this.#baseHeaders(headers);
    const bodyBuf = encodeBody(body, reqHeaders);

    return new Promise((resolve, reject) => {
      const chunks = [];
      let status = 0;
      let respHeaders = [];
      const done = () => {
        clearTimeout(timer);
        return this.#streams.delete(streamId);
      };
      const timer = setTimeout(() => {
        if (!done()) return;
        this.#cancelStream(service, streamId);
        reject(new Error(`RPC ${verb} ${path} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const finish = () => {
        if (!done()) return;
        const full = Buffer.concat(chunks);
        const headersOut = headerMap(respHeaders);
        if (binary) return resolve({ status, headers: headersOut, body: full });
        const text = full.toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status, headers: headersOut, text, json });
      };

      this.#streams.set(streamId, {
        onResponse: (resp) => {
          status = resp.status ?? 0;
          respHeaders = resp.headers ?? [];
          if (resp.body?.length) chunks.push(resp.body);
          if (resp.end_body) finish();
        },
        onBodyChunk: (chunk) => {
          if (chunk.data?.length) chunks.push(chunk.data);
          if (chunk.end_body) finish();
        },
        onReset: (reset) => {
          if (done()) reject(new Error(`RPC ${verb} ${path} reset (code=${reset.code ?? 0})`));
        },
        onError: (error) => {
          if (done()) reject(safeError(error));
        },
      });

      try {
        this.#sendFrame(service, {
          stream_id: streamId,
          request: { verb, path, headers: reqHeaders, body: bodyBuf, end_body: true },
        });
      } catch (error) {
        if (done()) reject(safeError(error));
      }
    });
  }

  // Opens a streaming RPC and parses SSE or NDJSON lines as body chunks arrive.
  // onEvent may return 'STOP' to finish early; the stream is then reset on the wire.
  streamEvents(verb, path, {
    body = null, headers = [], service = 'daemon', timeoutMs = 180000, onEvent = null, signal, collect = true,
  } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const streamId = this.#nextStreamId++;
    const reqHeaders = this.#baseHeaders([{ key: 'Content-Type', value: 'application/json' }, ...headers]);
    const bodyBuf = encodeBody(body, reqHeaders);

    return new Promise((resolve, reject) => {
      let status = 0;
      let respHeaders = [];
      let rawText = '';
      let lineBuf = '';
      const events = [];
      const decoder = new TextDecoder();
      const finish = ({ error, timedOut = false, cancel = false } = {}) => {
        if (!this.#streams.delete(streamId)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (cancel) this.#cancelStream(service, streamId);
        if (error) reject(error);
        else resolve({ status, headers: headerMap(respHeaders), rawText, events, timedOut });
      };
      const timer = setTimeout(() => finish({ timedOut: true, cancel: true }), timeoutMs);
      const abort = () => finish({ error: signal.reason, cancel: true });

      const processChunk = (bytes, end) => {
        try {
          const piece = decoder.decode(bytes ?? new Uint8Array(), { stream: !end });
          if (collect) rawText += piece;
          const lines = (lineBuf + piece).split('\n');
          lineBuf = end ? '' : lines.pop();
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:')) continue;
            const value = line.startsWith('data:') ? line.slice(5).trim() : line;
            if (!value || value === '[DONE]') continue;
            let parsed;
            try { parsed = JSON.parse(value); } catch { parsed = { raw: value }; }
            if (collect) events.push(parsed);
            if (onEvent?.(parsed) === 'STOP') return finish({ cancel: !end });
          }
          if (end) finish();
        } catch (error) {
          finish({ error, cancel: true });
        }
      };

      this.#streams.set(streamId, {
        onResponse: (resp) => {
          status = resp.status ?? 0;
          respHeaders = resp.headers ?? [];
          processChunk(resp.body, resp.end_body);
        },
        onBodyChunk: (chunk) => processChunk(chunk.data, chunk.end_body),
        onReset: (reset) => finish({ error: new Error(`Stream ${verb} ${path} reset (code=${reset.code ?? 0})`) }),
        onError: (error) => finish({ error: safeError(error) }),
      });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.#sendFrame(service, { stream_id: streamId, request: { verb, path, headers: reqHeaders, body: bodyBuf, end_body: true } });
      } catch (error) {
        finish({ error: safeError(error) });
      }
    });
  }

  listSessions() { return this.request('GET', '/api/session/list'); }
  listSkills() { return this.request('GET', '/skills'); }
  fsList(path = '/') { return this.request('POST', '/fs/list', { body: { path } }); }
  fsStat(path) { return this.request('POST', '/fs/stat', { body: { path } }); }
  fsRead(path, { offset = 0, len = 1048576 } = {}) { return this.request('POST', '/fs/read', { body: { path, offset, len } }); }
  fsLibrary({ preset = 'media', limit = 20, offset = 0 } = {}) {
    return this.request('POST', '/fs/library', { body: { preset, limit, offset } });
  }

  async fsWrite(path, data, { chunkBytes = 512 * 1024 } = {}) {
    const buf = Buffer.isBuffer(data) || data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), 'utf8');
    if (!(chunkBytes > 0)) throw new RangeError('chunkBytes must be positive');
    let last = null;
    let offset = 0;
    do {
      const slice = buf.subarray(offset, offset + chunkBytes);
      const first = offset === 0;
      last = await this.request('POST', '/fs/write', {
        body: { path, data_base64: slice.toString('base64'), overwrite: first, append: !first, create_parent: first },
      });
      if (last.status >= 400) return last;
      offset += chunkBytes;
    } while (offset < buf.length);
    return last;
  }

  fsRaw(path) {
    const encoded = String(path).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
    return this.request('GET', `/fs/raw/${encoded}`, { binary: true, timeoutMs: 120000 });
  }

  fsDelete(path, { recursive = false } = {}) { return this.request('POST', '/fs/delete', { body: { path, recursive } }); }

  async startSession(sessionId = randomUUID()) {
    const res = await this.request('POST', '/session/start', {
      body: {
        method: '/api/session/start',
        session_id: sessionId,
        params: { origin: 'fresh', lifecycle: 'persistent' },
      },
    });
    return { ...res, sessionId };
  }

  archiveSession(sessionId) { return this.request('POST', '/session/archive', { body: { session_id: sessionId } }); }
  deleteSession(sessionId) { return this.request('POST', '/session/delete', { body: { session_id: sessionId } }); }

  chatHistory(sessionId, { timeoutMs = 30000 } = {}) {
    const qs = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
    return this.request('GET', `/chat/history${qs}`, { timeoutMs });
  }

  chatSubscribe(sessionId, onEvent, { timeoutMs = 180000, signal, afterStreamSeq = 0, afterChatEventSeq = 0 } = {}) {
    if (!sessionId) return Promise.reject(new Error('Side chat session ID is required'));
    return this.streamEvents('POST', '/chat/subscribe', {
      body: {
        session_id: sessionId,
        after_stream_seq: afterStreamSeq,
        after_chat_event_seq: afterChatEventSeq,
        capabilities: ['delta_stream'],
      },
      collect: false,
      timeoutMs,
      signal,
      onEvent,
    });
  }

  chatStream({ sessionId, items, text, timeoutMs = 180000, onEvent = null } = {}) {
    return this.streamEvents('POST', '/chat/stream', {
      body: { items: items ?? [{ type: 'text', text }], ...(sessionId ? { session_id: sessionId } : {}) },
      headers: [{ key: 'x-request-id', value: randomUUID() }],
      timeoutMs,
      onEvent,
    });
  }

  // Races the live subscription against canonical history polling; both feed one tracker.
  async waitForAssistantReply({ sessionId, messageId, sentAtMs, timeoutMs = 180000 } = {}) {
    if (!sessionId || !messageId) throw new Error('Session and dispatched message ID are required');
    const tracker = createReplyTracker({ sessionId, messageId, sentAtMs });
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = performance.now() + timeoutMs;
    const remaining = () => Math.ceil(deadline - performance.now());

    const fromStream = Promise.withResolvers();
    this.chatSubscribe(sessionId, (event) => {
      const reply = tracker.observeRow({ ...event, ...event?.payload }, 'subscribe');
      if (!reply) return undefined;
      fromStream.resolve(reply);
      return 'STOP';
    }, { signal, timeoutMs }).catch(() => {
      // A reset or unsupported subscription is recovered from history polling.
    });

    const fromHistory = async () => {
      let polled = false;
      while (remaining() > 0) {
        if (polled) await delay(Math.min(1500, Math.max(0, remaining())), null, { signal });
        polled = true;
        if (remaining() <= 0) break;
        let response;
        try {
          response = await this.chatHistory(sessionId, { timeoutMs: Math.min(5000, remaining()) });
        } catch (error) {
          signal.throwIfAborted();
          if (!this.connected) throw safeError(error);
          continue;
        }
        signal.throwIfAborted();
        if ([401, 403, 404].includes(response.status)) throw new Error(`Chat history HTTP ${response.status}`);
        if (response.status !== 200) continue;
        const data = response.json?.result ?? response.json;
        const reply = tracker.scanHistory(data?.chat_events ?? []);
        if (reply) return reply;
      }
      const fallback = tracker.getFallback();
      if (fallback) return fallback;
      throw new Error(`Timed out waiting for the assistant reply to ${messageId}`);
    };

    try {
      const reply = await Promise.race([fromStream.promise, fromHistory()]);
      if (reply.failed) throw new Error(`Assistant turn ended unsuccessfully for ${messageId}`);
      return { sessionId, messageId, source: reply.source, message: reply.message };
    } finally {
      controller.abort();
    }
  }

  async sendAndWait({ sessionId, items, text, timeoutMs = 180000 } = {}) {
    if (!sessionId || (!items?.length && !text)) throw new Error('Side chat and prompt are required');
    const started = performance.now();
    const sentAtMs = Date.now();
    let messageId;
    const dispatch = await this.chatStream({
      sessionId, items, text, timeoutMs,
      onEvent: (record) => {
        const ack = record?.result ?? record?.payload ?? record;
        if (ack?.session_id === sessionId && ack.message_id && !record.event) {
          messageId = ack.message_id;
          return 'STOP';
        }
        return undefined;
      },
    });
    if (dispatch.status < 200 || dispatch.status >= 300 || !messageId) {
      throw new Error(`Chat dispatch did not acknowledge a message in the requested side chat (HTTP ${dispatch.status})`);
    }
    return this.waitForAssistantReply({
      sessionId, messageId, sentAtMs, timeoutMs: Math.max(1, timeoutMs - (performance.now() - started)),
    });
  }
}

const isAuthStatus = (status) => status === 401 || status === 403;

export class ConnectionManager {
  #resolveCredsFn;
  #createClientFn;
  #connectTimeoutMs;
  #creds = null;
  #current = null;
  #pending = null;

  constructor({
    resolveCredsFn = resolveCredentials,
    createClientFn = (creds) => new MuseRpcClient(creds),
    connectTimeoutMs = 15000,
  } = {}) {
    this.#resolveCredsFn = resolveCredsFn;
    this.#createClientFn = createClientFn;
    this.#connectTimeoutMs = connectTimeoutMs;
  }

  async getClient({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.#current?.client.connected) return this.#current;
    if (!forceRefresh && this.#pending) return this.#pending;
    this.#dropClient();
    if (forceRefresh) this.#creds = null;
    const attempt = this.#connect().finally(() => {
      if (this.#pending === attempt) this.#pending = null;
    });
    this.#pending = attempt;
    return attempt;
  }

  async #connect() {
    this.#creds ??= await this.#resolveCredsFn({ wakeIfNeeded: true });
    const creds = this.#creds;
    const client = this.#createClientFn(creds);
    try {
      await client.connect(this.#connectTimeoutMs);
    } catch (error) {
      try { client.close(); } catch {}
      throw error;
    }
    this.#current = {
      client,
      meta: {
        vmId: creds.vmId,
        vmName: creds.vmName ?? creds.vmId,
        vmType: creds.vmType ?? 'unknown',
        vmState: creds.vmState ?? 'unknown',
        mintMs: creds.mintMs ?? null,
        handshakeMs: client.handshakeMs,
      },
    };
    return this.#current;
  }

  // Retries once with fresh credentials when the session drops or the VM answers 401/403.
  async withClient(fn) {
    let session;
    const usedCachedCreds = this.#creds !== null;
    try {
      session = await this.getClient();
    } catch (error) {
      // Freshly resolved credentials that fail to connect are not retried; stale cached ones are.
      if (!usedCachedCreds) throw error;
      session = await this.getClient({ forceRefresh: true });
      return fn(session.client, session.meta);
    }
    try {
      const result = await fn(session.client, session.meta);
      if (!isAuthStatus(result?.status)) return result;
    } catch (error) {
      const authFailure = /\b(401|403)\b/.test(String(error?.message));
      if (session.client.connected && !authFailure) throw error;
    }
    session = await this.getClient({ forceRefresh: true });
    return fn(session.client, session.meta);
  }

  #dropClient() {
    const current = this.#current;
    this.#current = null;
    if (current) {
      try { current.client.close(); } catch {}
    }
  }

  close() {
    this.#dropClient();
    this.#creds = null;
  }
}
