// Noise_XX_25519_AESGCM_SHA256 initiator and transport cipher.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto';

const PROTOCOL_NAME = 'Noise_XX_25519_AESGCM_SHA256';
const DH_LEN = 32;
const TAG_LEN = 16;
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const EMPTY = Buffer.alloc(0);

const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

function hkdf2(chainingKey, input) {
  const prk = hmac(chainingKey, input);
  const t1 = hmac(prk, Buffer.of(1));
  const t2 = hmac(prk, Buffer.concat([t1, Buffer.of(2)]));
  return [t1, t2];
}

const generatePrivateKey = () => generateKeyPairSync('x25519').privateKey;
const rawPublicKey = (key) => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-DH_LEN);
const importPublicKey = (bytes) =>
  createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });

export class CipherState {
  #key;
  #counter = 0;
  #poisoned = false;

  constructor(key) {
    if (!Buffer.isBuffer(key) && !(key instanceof Uint8Array)) throw new TypeError('CipherState key must be bytes');
    if (key.length !== 32) throw new RangeError('CipherState key must be 32 bytes');
    this.#key = Buffer.from(key);
  }

  encrypt(aad, plain) {
    return this.#apply(false, aad, plain);
  }

  decrypt(aad, cipher) {
    return this.#apply(true, aad, cipher);
  }

  #apply(open, aad, bytes) {
    if (this.#poisoned) throw new Error('Noise cipher is dead after a previous failure');
    try {
      if (this.#counter >= Number.MAX_SAFE_INTEGER) throw new Error('Noise nonce exhausted');
      const iv = Buffer.alloc(12);
      iv.writeBigUInt64BE(BigInt(this.#counter), 4);
      this.#counter += 1;
      const input = Buffer.from(bytes);
      if (open) {
        if (input.length < TAG_LEN) throw new Error('Noise ciphertext shorter than its tag');
        const decipher = createDecipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_LEN });
        decipher.setAAD(aad ?? EMPTY);
        decipher.setAuthTag(input.subarray(-TAG_LEN));
        return Buffer.concat([decipher.update(input.subarray(0, -TAG_LEN)), decipher.final()]);
      }
      const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_LEN });
      cipher.setAAD(aad ?? EMPTY);
      return Buffer.concat([cipher.update(input), cipher.final(), cipher.getAuthTag()]);
    } catch (error) {
      this.#poisoned = true;
      this.#key.fill(0);
      throw error;
    }
  }
}

export class NoiseInitiator {
  #ck = Buffer.alloc(32);
  #h;
  #e;
  #s;
  #re = null;
  #cipher = null;
  #phase = 1;

  constructor(ephemeral = generatePrivateKey(), localStatic = generatePrivateKey()) {
    this.#ck.write(PROTOCOL_NAME, 'ascii');
    this.#h = Buffer.from(this.#ck);
    this.#mixHash(EMPTY);
    this.#e = ephemeral;
    this.#s = localStatic;
  }

  #enter(phase) {
    if (this.#phase !== phase) throw new Error('Noise handshake step called out of order');
    this.#phase = 0;
  }

  #mixHash(bytes) {
    this.#h = sha256(this.#h, bytes);
  }

  #mixKey(privateKey, peerPublic) {
    const [ck, key] = hkdf2(this.#ck, diffieHellman({ privateKey, publicKey: peerPublic }));
    this.#ck = ck;
    this.#cipher = new CipherState(key);
  }

  #encryptAndHash(plain) {
    const out = this.#cipher.encrypt(this.#h, plain);
    this.#mixHash(out);
    return out;
  }

  #decryptAndHash(cipher) {
    const out = this.#cipher.decrypt(this.#h, cipher);
    this.#mixHash(cipher);
    return out;
  }

  first(payload = EMPTY) {
    this.#enter(1);
    const e = rawPublicKey(this.#e);
    this.#mixHash(e);
    this.#mixHash(payload);
    this.#phase = 2;
    return Buffer.concat([e, payload]);
  }

  second(message) {
    this.#enter(2);
    const msg = Buffer.from(message);
    if (msg.length < DH_LEN + DH_LEN + TAG_LEN + TAG_LEN) throw new Error('Noise message 2 is too short');
    const re = msg.subarray(0, DH_LEN);
    this.#re = importPublicKey(re);
    this.#mixHash(re);
    this.#mixKey(this.#e, this.#re);
    const rs = this.#decryptAndHash(msg.subarray(DH_LEN, DH_LEN * 2 + TAG_LEN));
    this.#mixKey(this.#e, importPublicKey(rs));
    const payload = this.#decryptAndHash(msg.subarray(DH_LEN * 2 + TAG_LEN));
    this.#phase = 3;
    return payload;
  }

  third(payload = EMPTY) {
    this.#enter(3);
    const sealedStatic = this.#encryptAndHash(rawPublicKey(this.#s));
    this.#mixKey(this.#s, this.#re);
    const sealedPayload = this.#encryptAndHash(payload);
    this.#phase = 4;
    return Buffer.concat([sealedStatic, sealedPayload]);
  }

  split() {
    this.#enter(4);
    const [sendKey, receiveKey] = hkdf2(this.#ck, EMPTY);
    const send = new CipherState(sendKey);
    const receive = new CipherState(receiveKey);
    sendKey.fill(0);
    receiveKey.fill(0);
    this.#ck.fill(0);
    this.#h.fill(0);
    this.#e = this.#s = this.#re = this.#cipher = null;
    return {
      send: (plain) => send.encrypt(EMPTY, plain),
      receive: (cipher) => receive.decrypt(EMPTY, cipher),
    };
  }
}

export function buildHandshakePayload() {
  return Buffer.concat([Buffer.from([0x0a, 32]), randomBytes(32)]);
}
