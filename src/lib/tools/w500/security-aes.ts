/**
 * AES-GCM and AES-CBC text encryption with Web Crypto.
 *
 * Key sources:
 *  - password: PBKDF2-HMAC-SHA256 with a random 16-byte salt (iterations stated in the output)
 *  - raw key: 128, 192 or 256-bit key in hex or Base64
 *  - openssl: compatible with `openssl enc -aes-256-cbc -pbkdf2 -iter N -a`
 *
 * Reading what other software produced (decryption only, apart from ECB):
 *  - the encrypted text may be hex instead of Base64 (decodeCipherInput)
 *  - the IV may arrive separately instead of in front of the ciphertext (`ivText`)
 *  - a raw key may be given as text, the way CryptoJS and most "online AES" pages take it
 *  - "Salted__" text made without -pbkdf2 uses OpenSSL's older EVP_BytesToKey derivation,
 *    with SHA-256 (openssl enc without -pbkdf2) or MD5 (openssl enc -md md5, and CryptoJS
 *    when it is handed a passphrase); decryption tries PBKDF2 first and then those two
 *  - ECB, which Web Crypto does not offer, is built from its CBC primitive (see ecbEncrypt)
 *
 * PostHog, 17 Nov to 1 Dec 2026: 26 visitors pressed Decrypt and most never saw a
 * plaintext. The page could only read its own layout, and answered hex, a separate IV,
 * a text key or CryptoJS output with "the padding is invalid", which sent people off to
 * recheck a password that was right.
 *
 * Output formats:
 *  - compact: Base64 of salt (password mode only) + IV + ciphertext (GCM includes the 16-byte tag at the end)
 *  - json: every parameter spelled out, so the bundle can be decrypted elsewhere
 *  - openssl: Base64 of "Salted__" + 8-byte salt + ciphertext
 */
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  concatBytes,
  decodeBytes,
  randomBytes,
  toArrayBuffer,
  utf8Decode,
  utf8Encode,
} from './security-encoding';

export type AesMode = 'GCM' | 'CBC' | 'ECB';
export type KeyEncoding = 'hex' | 'base64' | 'utf8';
export type KeySource = 'password' | 'raw' | 'openssl';
export type OutputFormat = 'compact' | 'json';

/** OWASP Password Storage Cheat Sheet figure for PBKDF2-HMAC-SHA256. */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
/** `openssl enc -pbkdf2` default when -iter is not given (OpenSSL 1.1.1 and 3.x). */
export const OPENSSL_DEFAULT_ITERATIONS = 10_000;
export const SALT_BYTES = 16;
export const IV_BYTES: Record<AesMode, number> = { GCM: 12, CBC: 16, ECB: 0 };
const BLOCK = 16;
export const GCM_TAG_BYTES = 16;

export type EncryptOptions = {
  mode: AesMode;
  source: KeySource;
  /** Password for password/openssl sources. */
  password?: string;
  /** Raw key as hex, Base64 or text (its UTF-8 bytes) for the raw source. */
  key?: string;
  keyEncoding?: KeyEncoding;
  iterations?: number;
  format?: OutputFormat;
  /** Fixed salt / IV for tests and reproducible examples. Never reuse an IV with the same key in real use. */
  salt?: Uint8Array;
  iv?: Uint8Array;
};

export type EncryptResult = {
  output: string;
  saltHex: string | null;
  ivHex: string;
  ciphertextHex: string;
  tagHex: string | null;
  keyBits: number;
  iterations: number | null;
  layout: string;
};

export type AesBundle = {
  v: 1;
  alg: 'AES-GCM' | 'AES-CBC';
  kdf: 'PBKDF2-SHA256' | 'none';
  iter?: number;
  salt?: string;
  iv: string;
  ct: string;
};

/**
 * Why a decryption failed, as a fixed word. The page reports this (never the
 * input) so the next look at the data can tell a wrong password from a format
 * the tool does not read.
 */
export type AesErrorCode =
  | 'empty' | 'bad_json' | 'bad_input' | 'bad_key' | 'bad_iv' | 'too_short' | 'missing_secret'
  | 'not_openssl' | 'auth_failed' | 'bad_padding' | 'not_utf8' | 'unsupported';

export class AesError extends Error {
  code: AesErrorCode;
  constructor(code: AesErrorCode, message: string) {
    super(message);
    this.name = 'AesError';
    this.code = code;
  }
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('Web Crypto is not available. Use a current browser over HTTPS.');
  return s;
}

export async function pbkdf2Sha256(password: string, salt: Uint8Array, iterations: number, bytes: number): Promise<Uint8Array> {
  if (!Number.isInteger(iterations) || iterations < 1) throw new Error('Iterations must be a positive whole number.');
  const base = await subtle().importKey('raw', toArrayBuffer(utf8Encode(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations }, base, bytes * 8);
  return new Uint8Array(bits);
}

export function parseRawKey(key: string, encoding: KeyEncoding): Uint8Array {
  let bytes: Uint8Array;
  try {
    // A text key is used exactly as typed: a space can be part of it.
    bytes = decodeBytes(encoding === 'utf8' ? key : key.trim(), encoding);
  } catch (e) {
    throw new AesError('bad_key', `The key is not valid ${encoding === 'hex' ? 'hex' : 'Base64'}: ${(e as Error).message} If your key is a word or phrase, choose Text.`);
  }
  if (![16, 24, 32].includes(bytes.length)) {
    throw new AesError('bad_key', encoding === 'utf8'
      ? `An AES key must be 16, 24 or 32 bytes (128, 192 or 256 bits); this text is ${bytes.length} bytes. If the other side turned a shorter password into a key, choose Password or OpenSSL enc instead.`
      : `An AES key must be 16, 24 or 32 bytes (128, 192 or 256 bits); this one is ${bytes.length} bytes.`);
  }
  return bytes;
}

/**
 * Reads encrypted text or an IV as hex when it is nothing but an even number of
 * hex digits, and as Base64 otherwise.
 *
 * Every hex string is also legal Base64, so one of the two has to win. Base64
 * of random bytes uses 64 symbols and only 22 of them are hex digits, so a
 * 16-byte value in Base64 happens to be all hex about once in 10^11 times; a
 * pasted hex string read as Base64 fails every time. Spaces, colons and a
 * leading 0x are how hex dumps are written and are ignored.
 */
export function decodeCipherInput(text: string): { bytes: Uint8Array; encoding: 'hex' | 'base64' } {
  const hex = text.replace(/[\s:]/g, '').replace(/^0x/i, '');
  if (hex.length >= 2 && hex.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(hex)) {
    return { bytes: decodeBytes(hex, 'hex'), encoding: 'hex' };
  }
  return { bytes: base64ToBytes(text), encoding: 'base64' };
}

export function generateKey(bits: 128 | 192 | 256 = 256): Uint8Array {
  return randomBytes(bits / 8);
}

async function importAesKey(raw: Uint8Array, mode: AesMode, usage: KeyUsage): Promise<CryptoKey> {
  try {
    return await subtle().importKey('raw', toArrayBuffer(raw), { name: mode === 'GCM' ? 'AES-GCM' : 'AES-CBC' }, false, [usage]);
  } catch (e) {
    if (raw.length === 24) throw new AesError('unsupported', 'This browser does not support 192-bit AES keys in Web Crypto (Chrome and Edge refuse them). Use a 128 or 256-bit key.');
    throw e;
  }
}

const ZERO_BLOCK = new Uint8Array(BLOCK);

/**
 * ECB from Web Crypto's CBC, which is the only block primitive it exposes.
 *
 * CBC encrypts block i as E(P_i xor C_{i-1}), with the IV standing in for
 * C_0. With a zero IV the first output block is therefore E(P_1), so each
 * block is encrypted as its own one-block CBC message and the padding block
 * Web Crypto appends is dropped. NIST SP 800-38A F.1 vectors pin the result.
 */
async function ecbEncrypt(rawKey: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const key = await importAesKey(rawKey, 'CBC', 'encrypt');
  const pad = BLOCK - (plaintext.length % BLOCK);
  const padded = concatBytes(plaintext, new Uint8Array(pad).fill(pad));
  const out = new Uint8Array(padded.length);
  // Batches keep a long text from queueing thousands of promises at once.
  for (let start = 0; start < padded.length; start += BLOCK * 256) {
    const end = Math.min(padded.length, start + BLOCK * 256);
    const jobs: Promise<ArrayBuffer>[] = [];
    for (let o = start; o < end; o += BLOCK) {
      jobs.push(subtle().encrypt({ name: 'AES-CBC', iv: toArrayBuffer(ZERO_BLOCK) }, key, toArrayBuffer(padded.slice(o, o + BLOCK))));
    }
    const blocks = await Promise.all(jobs);
    blocks.forEach((b, n) => out.set(new Uint8Array(b).subarray(0, BLOCK), start + n * BLOCK));
  }
  return out;
}

/**
 * The reverse, in two calls whatever the length. CBC decryption with a zero
 * IV returns D(C_i) xor C_{i-1}, so xoring the previous ciphertext block back
 * in leaves D(C_i), which is ECB. Web Crypto insists on valid PKCS#7 at the
 * end of what it decrypts, so one extra block is appended that decrypts to a
 * full block of padding: E(pad xor C_n), made by CBC-encrypting nothing with
 * C_n as the IV. The message's own padding is then checked here.
 */
async function ecbDecrypt(rawKey: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  if (ciphertext.length === 0 || ciphertext.length % BLOCK !== 0) {
    throw new AesError('bad_input', `AES-ECB ciphertext is a whole number of 16-byte blocks; this is ${ciphertext.length} bytes. Check that all of it was pasted and that the mode is right.`);
  }
  const last = ciphertext.slice(ciphertext.length - BLOCK);
  const padBlock = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: toArrayBuffer(last) }, await importAesKey(rawKey, 'CBC', 'encrypt'), new ArrayBuffer(0)));
  const mixed = new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: toArrayBuffer(ZERO_BLOCK) }, await importAesKey(rawKey, 'CBC', 'decrypt'), toArrayBuffer(concatBytes(ciphertext, padBlock))));
  for (let i = BLOCK; i < mixed.length; i++) mixed[i] ^= ciphertext[i - BLOCK];
  const pad = mixed[mixed.length - 1];
  const ok = pad >= 1 && pad <= BLOCK && mixed.subarray(mixed.length - pad).every((b) => b === pad);
  if (!ok) throw new AesError('bad_padding', 'Decryption failed: the padding is invalid. The key is wrong, or this was not encrypted with AES-ECB and PKCS#7 padding.');
  return mixed.slice(0, mixed.length - pad);
}

async function aesEncrypt(mode: AesMode, rawKey: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  if (mode === 'ECB') return ecbEncrypt(rawKey, plaintext);
  const params = mode === 'GCM' ? { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 } : { name: 'AES-CBC', iv: toArrayBuffer(iv) };
  return new Uint8Array(await subtle().encrypt(params, await importAesKey(rawKey, mode, 'encrypt'), toArrayBuffer(plaintext)));
}

async function aesDecrypt(mode: AesMode, rawKey: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  if (mode === 'ECB') return ecbDecrypt(rawKey, ciphertext);
  const params = mode === 'GCM' ? { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 } : { name: 'AES-CBC', iv: toArrayBuffer(iv) };
  const key = await importAesKey(rawKey, mode, 'decrypt');
  try {
    return new Uint8Array(await subtle().decrypt(params, key, toArrayBuffer(ciphertext)));
  } catch {
    throw mode === 'GCM'
      ? new AesError('auth_failed', 'Decryption failed: the authentication tag does not match. The password or key is wrong, a setting differs, or the data was changed.')
      : new AesError('bad_padding', 'Decryption failed: the padding is invalid. The password or key is wrong or a setting differs.');
  }
}

/** OpenSSL `enc -pbkdf2`: PBKDF2-SHA256 produces key || IV in one call. */
async function opensslKeyIv(password: string, salt: Uint8Array, iterations: number, keyBytes = 32): Promise<{ key: Uint8Array; iv: Uint8Array }> {
  const kiv = await pbkdf2Sha256(password, salt, iterations, keyBytes + 16);
  return { key: kiv.slice(0, keyBytes), iv: kiv.slice(keyBytes) };
}

export type LegacyDigest = 'SHA-256' | 'MD5';

/**
 * EVP_BytesToKey with one round, what `openssl enc` does when -pbkdf2 is not
 * given: D_1 = H(password || salt), D_i = H(D_{i-1} || password || salt), and
 * key || IV is read off the front of D_1 || D_2 || ... One hash per block
 * makes guessing cheap, so this is only for reading existing data.
 */
export async function evpBytesToKey(password: string, salt: Uint8Array, digest: LegacyDigest, keyBytes = 32): Promise<{ key: Uint8Array; iv: Uint8Array }> {
  let hash: (data: Uint8Array) => Promise<Uint8Array>;
  if (digest === 'MD5') {
    // Web Crypto has no MD5. Loaded only when this path runs.
    const [{ default: MD5 }, { default: WordArray }] = await Promise.all([import('crypto-js/md5'), import('crypto-js/lib-typedarrays')]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    hash = async (data) => decodeBytes(MD5(WordArray.create(data as any)).toString(), 'hex');
  } else {
    hash = async (data) => new Uint8Array(await subtle().digest('SHA-256', toArrayBuffer(data)));
  }
  const pw = utf8Encode(password);
  let out: Uint8Array = new Uint8Array(0);
  let prev: Uint8Array = new Uint8Array(0);
  while (out.length < keyBytes + 16) {
    prev = await hash(concatBytes(prev, pw, salt));
    out = concatBytes(out, prev);
  }
  return { key: out.slice(0, keyBytes), iv: out.slice(keyBytes, keyBytes + 16) };
}

const OPENSSL_MAGIC = utf8Encode('Salted__');

export async function encryptText(plaintext: string, opts: EncryptOptions): Promise<EncryptResult> {
  const data = utf8Encode(plaintext);
  if (opts.source === 'openssl') {
    if (!opts.password) throw new Error('Enter a password.');
    const iterations = opts.iterations ?? OPENSSL_DEFAULT_ITERATIONS;
    const salt = opts.salt ?? randomBytes(8);
    if (salt.length !== 8) throw new Error('OpenSSL uses an 8-byte salt.');
    const { key, iv } = await opensslKeyIv(opts.password, salt, iterations);
    const ct = await aesEncrypt('CBC', key, iv, data);
    return {
      output: bytesToBase64(concatBytes(OPENSSL_MAGIC, salt, ct)),
      saltHex: bytesToHex(salt),
      ivHex: bytesToHex(iv),
      ciphertextHex: bytesToHex(ct),
      tagHex: null,
      keyBits: 256,
      iterations,
      layout: '"Salted__" (8 bytes) + salt (8) + AES-256-CBC ciphertext; key and IV both come from PBKDF2-SHA256',
    };
  }

  const mode = opts.mode;
  if (mode === 'ECB') {
    // No IV to carry and nothing to derive, so the output is the ciphertext alone.
    if (opts.source !== 'raw') throw new Error('AES-ECB here takes a raw key. Choose Raw key, or use GCM with a password.');
    const keyBytes = parseRawKey(opts.key ?? '', opts.keyEncoding ?? 'hex');
    const ct = await aesEncrypt('ECB', keyBytes, ZERO_BLOCK, data);
    return {
      output: bytesToBase64(ct),
      saltHex: null,
      ivHex: '',
      ciphertextHex: bytesToHex(ct),
      tagHex: null,
      keyBits: keyBytes.length * 8,
      iterations: null,
      layout: 'Base64 of ciphertext (PKCS#7 padded); ECB has no IV',
    };
  }
  const iv = opts.iv ?? randomBytes(IV_BYTES[mode]);
  if (iv.length !== IV_BYTES[mode]) throw new Error(`AES-${mode} needs a ${IV_BYTES[mode]}-byte IV.`);
  let keyBytes: Uint8Array;
  let salt: Uint8Array | null = null;
  let iterations: number | null = null;
  if (opts.source === 'password') {
    if (!opts.password) throw new Error('Enter a password.');
    iterations = opts.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
    salt = opts.salt ?? randomBytes(SALT_BYTES);
    keyBytes = await pbkdf2Sha256(opts.password, salt, iterations, 32);
  } else {
    keyBytes = parseRawKey(opts.key ?? '', opts.keyEncoding ?? 'hex');
  }
  const ct = await aesEncrypt(mode, keyBytes, iv, data);
  const format = opts.format ?? 'compact';
  let output: string;
  if (format === 'json') {
    const bundle: AesBundle = {
      v: 1,
      alg: mode === 'GCM' ? 'AES-GCM' : 'AES-CBC',
      kdf: salt ? 'PBKDF2-SHA256' : 'none',
      ...(salt ? { iter: iterations ?? undefined, salt: bytesToBase64(salt) } : {}),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(ct),
    };
    output = JSON.stringify(bundle);
  } else {
    output = bytesToBase64(salt ? concatBytes(salt, iv, ct) : concatBytes(iv, ct));
  }
  const tag = mode === 'GCM' ? ct.slice(ct.length - GCM_TAG_BYTES) : null;
  const body = mode === 'GCM' ? ct.slice(0, ct.length - GCM_TAG_BYTES) : ct;
  const parts = [salt ? `salt (${SALT_BYTES} bytes)` : null, `IV (${IV_BYTES[mode]})`, mode === 'GCM' ? 'ciphertext + 16-byte tag' : 'ciphertext (PKCS#7 padded)'].filter(Boolean);
  return {
    output,
    saltHex: salt ? bytesToHex(salt) : null,
    ivHex: bytesToHex(iv),
    ciphertextHex: bytesToHex(body),
    tagHex: tag ? bytesToHex(tag) : null,
    keyBits: keyBytes.length * 8,
    iterations,
    layout: format === 'json' ? 'JSON with Base64 fields' : `Base64 of ${parts.join(' + ')}`,
  };
}

export type DecryptOptions = Omit<EncryptOptions, 'format' | 'salt' | 'iv'> & {
  /**
   * The IV as hex or Base64, for a raw key when it was sent apart from the
   * ciphertext. Empty means it is the first bytes of the encrypted text.
   */
  ivText?: string;
};

export type DecryptDetail = {
  text: string;
  /** How the pasted text was read. */
  inputEncoding: 'hex' | 'base64' | 'json';
  /** Where the IV came from; null when the mode or format has none to find. */
  ivFrom: 'field' | 'prefix' | 'bundle' | 'derived' | null;
  /** For "Salted__" input, the derivation that produced a readable result. */
  kdf: 'PBKDF2-SHA256' | 'EVP-SHA256' | 'EVP-MD5' | null;
};

/** decryptDetailed for callers that only want the text. */
export async function decryptText(input: string, opts: DecryptOptions): Promise<string> {
  return (await decryptDetailed(input, opts)).text;
}

export async function decryptDetailed(input: string, opts: DecryptOptions): Promise<DecryptDetail> {
  const text = input.trim();
  if (!text) throw new AesError('empty', 'Paste the encrypted text first.');

  if (text.startsWith('{')) {
    let bundle: AesBundle;
    try {
      bundle = JSON.parse(text);
    } catch {
      throw new AesError('bad_json', 'The JSON bundle could not be parsed.');
    }
    if (!bundle || typeof bundle !== 'object' || typeof bundle.iv !== 'string' || typeof bundle.ct !== 'string') {
      throw new AesError('bad_json', 'The JSON bundle needs "iv" and "ct" fields in Base64.');
    }
    const mode: AesMode = bundle.alg === 'AES-CBC' ? 'CBC' : 'GCM';
    const iv = base64ToBytes(bundle.iv);
    const ct = base64ToBytes(bundle.ct);
    let key: Uint8Array;
    if (bundle.kdf === 'PBKDF2-SHA256') {
      if (!opts.password) throw new AesError('missing_secret', 'This bundle was encrypted with a password. Enter it.');
      key = await pbkdf2Sha256(opts.password, base64ToBytes(bundle.salt ?? ''), bundle.iter ?? DEFAULT_PBKDF2_ITERATIONS, 32);
    } else {
      key = parseRawKey(opts.key ?? '', opts.keyEncoding ?? 'hex');
    }
    return { text: utf8OrError(await aesDecrypt(mode, key, iv, ct)), inputEncoding: 'json', ivFrom: 'bundle', kdf: bundle.kdf === 'PBKDF2-SHA256' ? 'PBKDF2-SHA256' : null };
  }

  let raw: Uint8Array;
  let inputEncoding: 'hex' | 'base64';
  try {
    ({ bytes: raw, encoding: inputEncoding } = decodeCipherInput(text));
  } catch {
    throw new AesError('bad_input', 'The input is neither Base64 nor hex. Paste the whole output, including any trailing = signs.');
  }

  const isOpenssl = raw.length >= 16 && OPENSSL_MAGIC.every((b, i) => raw[i] === b);
  if (opts.source === 'openssl' || isOpenssl) {
    if (!isOpenssl) throw new AesError('not_openssl', 'OpenSSL output starts with "U2FsdGVkX1" (Base64 of "Salted__"). This input does not.');
    if (!opts.password) throw new AesError('missing_secret', 'Enter the password used with openssl enc.');
    const salt = raw.slice(8, 16);
    const body = raw.slice(16);
    const attempts: [NonNullable<DecryptDetail['kdf']>, () => Promise<{ key: Uint8Array; iv: Uint8Array }>][] = [
      ['PBKDF2-SHA256', () => opensslKeyIv(opts.password!, salt, opts.iterations ?? OPENSSL_DEFAULT_ITERATIONS)],
      ['EVP-SHA256', () => evpBytesToKey(opts.password!, salt, 'SHA-256')],
      ['EVP-MD5', () => evpBytesToKey(opts.password!, salt, 'MD5')],
    ];
    for (const [kdf, derive] of attempts) {
      const { key, iv } = await derive();
      try {
        // A wrong key passes the padding check about once in 256 tries, and
        // what comes out is then noise, so it must also be text to count.
        return { text: utf8OrError(await aesDecrypt('CBC', key, iv, body)), inputEncoding, ivFrom: 'derived', kdf };
      } catch (e) {
        if (!(e instanceof AesError) || (e.code !== 'bad_padding' && e.code !== 'not_utf8')) throw e;
      }
    }
    throw new AesError('bad_padding', 'Decryption failed: the padding is invalid. The password is wrong, or the -iter value differs. This "Salted__" text was tried as openssl enc -pbkdf2 with the iterations above, as openssl enc without -pbkdf2 (SHA-256), and as CryptoJS or openssl enc -md md5; none gave readable text.');
  }

  const mode = opts.mode;
  const ivLen = IV_BYTES[mode];
  if (opts.source === 'password') {
    if (mode === 'ECB') throw new AesError('unsupported', 'AES-ECB here takes a raw key. Choose Raw key.');
    if (!opts.password) throw new AesError('missing_secret', 'Enter the password.');
    const min = SALT_BYTES + ivLen + (mode === 'GCM' ? GCM_TAG_BYTES : 16);
    if (raw.length < min) {
      throw new AesError('too_short', `Too short for AES-${mode} with a password: expected at least ${min} bytes, got ${raw.length}. Password mode reads text this page encrypted (salt, then IV, then ciphertext). For data from other software, choose Raw key if you have the key itself, or paste the whole "U2FsdGVkX1..." text if it came from OpenSSL or CryptoJS.`);
    }
    const salt = raw.slice(0, SALT_BYTES);
    const iv = raw.slice(SALT_BYTES, SALT_BYTES + ivLen);
    const key = await pbkdf2Sha256(opts.password, salt, opts.iterations ?? DEFAULT_PBKDF2_ITERATIONS, 32);
    return { text: utf8OrError(await aesDecrypt(mode, key, iv, raw.slice(SALT_BYTES + ivLen))), inputEncoding, ivFrom: 'prefix', kdf: 'PBKDF2-SHA256' };
  }

  const key = parseRawKey(opts.key ?? '', opts.keyEncoding ?? 'hex');
  if (mode === 'ECB') return { text: utf8OrError(await aesDecrypt('ECB', key, ZERO_BLOCK, raw)), inputEncoding, ivFrom: null, kdf: null };

  const ivText = opts.ivText?.trim();
  if (ivText) {
    let iv: Uint8Array;
    try {
      iv = decodeCipherInput(ivText).bytes;
    } catch {
      throw new AesError('bad_iv', 'The IV is neither hex nor Base64.');
    }
    // GCM is specified for other IV lengths and some libraries use 16; CBC is always one block.
    if (mode === 'CBC' && iv.length !== 16) throw new AesError('bad_iv', `An AES-CBC IV is 16 bytes (32 hex digits); this one is ${iv.length}.`);
    if (iv.length === 0) throw new AesError('bad_iv', 'The IV is empty.');
    const min = mode === 'GCM' ? GCM_TAG_BYTES : 16;
    if (raw.length < min) throw new AesError('too_short', `Too short for AES-${mode}: expected at least ${min} bytes of ciphertext, got ${raw.length}.`);
    return { text: utf8OrError(await aesDecrypt(mode, key, iv, raw)), inputEncoding, ivFrom: 'field', kdf: null };
  }
  const min = ivLen + (mode === 'GCM' ? GCM_TAG_BYTES : 16);
  if (raw.length < min) {
    throw new AesError('too_short', `Too short for AES-${mode}: expected at least ${min} bytes, got ${raw.length}. With the IV field empty the first ${ivLen} bytes are read as the IV; if yours came separately, paste it there.`);
  }
  try {
    return { text: utf8OrError(await aesDecrypt(mode, key, raw.slice(0, ivLen), raw.slice(ivLen))), inputEncoding, ivFrom: 'prefix', kdf: null };
  } catch (e) {
    if (e instanceof AesError && (e.code === 'auth_failed' || e.code === 'bad_padding')) {
      throw new AesError(e.code, `${e.message} With the IV field empty the first ${ivLen} bytes are read as the IV; if yours came separately, paste it there.`);
    }
    throw e;
  }
}

function utf8OrError(bytes: Uint8Array): string {
  try {
    return utf8Decode(bytes);
  } catch {
    throw new AesError('not_utf8', 'Decrypted, but the result is not UTF-8 text. It may be binary data or the wrong settings.');
  }
}

/** Raw AES block primitives, exposed for known-answer tests against NIST vectors. */
export async function aesEncryptRaw(mode: AesMode, key: Uint8Array, iv: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  return aesEncrypt(mode, key, iv, plaintext);
}

export async function aesDecryptRaw(mode: AesMode, key: Uint8Array, iv: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array> {
  return aesDecrypt(mode, key, iv, ciphertext);
}
