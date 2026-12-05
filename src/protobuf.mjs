// Protobuf codec and transport fragmentation for the Hatch Noise multiplex.
// Schemas come from noise_envelope.proto and noise_transport.proto; index + 1 is the field number.
import { randomBytes } from 'node:crypto';

export const SERVICES = Object.freeze({ daemon: 0, sentinel: 1, vault: 2, authd: 3, ssh_access: 4, yolk: 5 });
export const MAX_CHUNK_BYTES = 65489;
export const MAX_CHUNKS = 256;
export const MAX_PENDING_ASSEMBLIES = 16;

const SCHEMAS = {
  NoiseTransportFrame: ['chunk_id:i64', 'chunk_index:uint', 'total_chunks:uint', 'payload:bytes'],
  ServiceRequest: ['service:uint', 'payload:bytes'],
  ServiceResponse: ['payload:bytes'],
  ServiceFrame: [
    'stream_id:i64',
    'request:ApplicationRequest',
    'response:ApplicationResponse',
    'body_chunk:BodyChunk',
    'reset:Reset',
  ],
  ApplicationRequest: ['verb:str', 'path:str', 'headers:*Header', 'body:bytes', 'end_body:bool'],
  ApplicationResponse: ['status:int32', 'headers:*Header', 'body:bytes', 'end_body:bool'],
  Header: ['key:str', 'value:str'],
  BodyChunk: ['data:bytes', 'end_body:bool'],
  Reset: ['code:uint', 'reason:str'],
};

const FIELDS = Object.fromEntries(
  Object.entries(SCHEMAS).map(([type, rows]) => [
    type,
    rows.map((row, index) => {
      const [name, spec] = row.split(':');
      const repeated = spec.startsWith('*');
      const base = repeated ? spec.slice(1) : spec;
      return { number: index + 1, name, base, repeated, scalar: ['i64', 'uint', 'int32', 'bool'].includes(base) };
    }),
  ]),
);

// ServiceFrame fields 2..5 form the `kind` oneof.
const ONEOF = { ServiceFrame: new Set(['request', 'response', 'body_chunk', 'reset']) };
// NoiseTransportFrame fields are proto3 `optional`, so explicit zeros are serialized.
const EXPLICIT_PRESENCE = new Set(['NoiseTransportFrame']);

function fieldsOf(type) {
  const fields = FIELDS[type];
  if (!fields) throw new Error(`Unknown protobuf message type: ${type}`);
  return fields;
}

function encodeVarint(value) {
  let n = BigInt.asUintN(64, typeof value === 'boolean' ? BigInt(value ? 1 : 0) : BigInt(value));
  const out = [];
  while (n >= 0x80n) {
    out.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function toBytes(value, base) {
  if (base === 'str') return Buffer.from(String(value), 'utf8');
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  throw new TypeError('Expected bytes');
}

export function encode(type, object) {
  const fields = fieldsOf(type);
  const oneof = ONEOF[type];
  const out = [];
  let variant = null;
  for (const field of fields) {
    const value = object?.[field.name];
    if (value == null) continue;
    if (oneof?.has(field.name)) {
      if (variant) throw new Error(`${type} sets more than one oneof variant (${variant}, ${field.name})`);
      variant = field.name;
    }
    const items = field.repeated ? value : [value];
    if (field.repeated && !Array.isArray(value)) throw new TypeError(`${type}.${field.name} must be an array`);
    for (const item of items) {
      if (field.scalar) {
        const isZero = typeof item === 'boolean' ? !item : BigInt(item) === 0n;
        if (isZero && !EXPLICIT_PRESENCE.has(type)) continue;
        out.push(encodeVarint(field.number * 8), encodeVarint(item));
        continue;
      }
      const message = FIELDS[field.base] !== undefined;
      const bytes = message ? encode(field.base, item) : toBytes(item, field.base);
      if (!message && bytes.length === 0 && !EXPLICIT_PRESENCE.has(type)) continue;
      out.push(encodeVarint(field.number * 8 + 2), encodeVarint(bytes.length), bytes);
    }
  }
  return Buffer.concat(out);
}

export function decode(type, input) {
  const fields = fieldsOf(type);
  const byNumber = new Map(fields.map((f) => [f.number, f]));
  const oneof = ONEOF[type];
  const data = Buffer.from(input);
  const out = {};
  let variant = null;
  let pos = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = data[pos++];
      if (byte === undefined || (shift === 63n && byte > 1)) break;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw new Error(`Invalid varint in ${type}`);
  };

  while (pos < data.length) {
    const tag = readVarint();
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (number < 1 || number > 0x1fffffff) throw new Error(`Invalid field tag in ${type}`);
    let raw;
    if (wire === 0) {
      raw = readVarint();
    } else {
      const length = wire === 2 ? Number(readVarint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0) throw new Error(`Unsupported wire type ${wire} in ${type}`);
      if (length > data.length - pos) throw new Error(`Truncated field ${number} in ${type}`);
      raw = data.subarray(pos, pos + length);
      pos += length;
    }
    const field = byNumber.get(number);
    if (!field) continue;
    if (wire !== (field.scalar ? 0 : 2)) throw new Error(`Wrong wire type for ${type}.${field.name}`);

    let value;
    switch (field.base) {
      case 'i64': value = BigInt.asIntN(64, raw); break;
      case 'uint': value = Number(BigInt.asUintN(32, raw)); break;
      case 'int32': value = Number(BigInt.asIntN(32, raw)); break;
      case 'bool': value = raw !== 0n; break;
      case 'str': value = raw.toString('utf8'); break;
      case 'bytes': value = Buffer.from(raw); break;
      default: value = decode(field.base, raw);
    }

    if (oneof?.has(field.name)) {
      if (variant && variant !== field.name) delete out[variant];
      variant = field.name;
    }
    if (field.repeated) (out[field.name] ??= []).push(value);
    else out[field.name] = value;
  }
  return out;
}

function resolveService(service) {
  if (typeof service === 'number' && Object.values(SERVICES).includes(service)) return service;
  if (typeof service === 'string' && Object.hasOwn(SERVICES, service)) return SERVICES[service];
  throw new Error(`Unknown Hatch service: ${String(service)}`);
}

export function fragmentServiceRequest(service, serviceFrameBytes) {
  const request = encode('ServiceRequest', { service: resolveService(service), payload: serviceFrameBytes });
  const totalChunks = Math.max(1, Math.ceil(request.length / MAX_CHUNK_BYTES));
  if (totalChunks > MAX_CHUNKS) {
    throw new Error(`Service request needs ${totalChunks} chunks; the limit is ${MAX_CHUNKS}`);
  }
  const chunkId = randomBytes(8).readBigInt64LE(0);
  const frames = [];
  for (let index = 0; index < totalChunks; index++) {
    frames.push(encode('NoiseTransportFrame', {
      chunk_id: chunkId,
      chunk_index: index,
      total_chunks: totalChunks,
      payload: request.subarray(index * MAX_CHUNK_BYTES, (index + 1) * MAX_CHUNK_BYTES),
    }));
  }
  return frames;
}

export class FrameReassembler {
  // Insertion order doubles as LRU order: the first key is the oldest assembly.
  #pending = new Map();

  get pendingCount() {
    return this.#pending.size;
  }

  push(rawFrameBytes) {
    const frame = decode('NoiseTransportFrame', rawFrameBytes);
    const total = frame.total_chunks ?? 1;
    const index = frame.chunk_index ?? 0;
    const payload = frame.payload ?? Buffer.alloc(0);
    if (total < 1 || total > MAX_CHUNKS) throw new Error(`Invalid total_chunks ${total}`);
    if (index >= total) throw new Error(`chunk_index ${index} is outside total_chunks ${total}`);
    if (payload.length > MAX_CHUNK_BYTES) throw new Error(`Chunk payload exceeds ${MAX_CHUNK_BYTES} bytes`);
    if (total === 1) return payload;

    const key = String(frame.chunk_id ?? 0n);
    let entry = this.#pending.get(key);
    if (entry) {
      if (entry.total !== total) throw new Error(`Chunk ${key} changed total_chunks mid-assembly`);
      this.#pending.delete(key);
    } else {
      if (this.#pending.size >= MAX_PENDING_ASSEMBLIES) this.#pending.delete(this.#pending.keys().next().value);
      entry = { total, received: 0, chunks: new Array(total) };
    }
    this.#pending.set(key, entry);

    if (entry.chunks[index] === undefined) {
      entry.chunks[index] = payload;
      entry.received += 1;
    }
    if (entry.received < entry.total) return null;
    this.#pending.delete(key);
    return Buffer.concat(entry.chunks);
  }
}
