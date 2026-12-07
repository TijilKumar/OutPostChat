/**
 * RFC 5054 (3072-bit MODP Group 15) SRP-6a Zero-Knowledge PAKE.
 * Pure BigInt + Web Crypto SHA-256/PBKDF2 so it runs identically in Browser & Node.js
 * with zero WASM/native binary bundling dependencies.
 */

const N_HEX =
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1' +
  '29024E088A67CC74020BBEA63B139B22514A08798E3404DD' +
  'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245' +
  'E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
  'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D' +
  'C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
  '83655D23DCA3AD961C62F356208552BB9ED529077096966D' +
  '670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
  'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9' +
  'DE2BCBF6955817183995497CEA956AE515D2261898FA0510' +
  '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64' +
  'ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
  'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6B' +
  'F12FFA06D98A0864D87602733EC86A64521F2B18177B200C' +
  'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB31' +
  '43DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';

export const SRP_N = BigInt(`0x${N_HEX}`);
export const SRP_G = 2n;
export const SRP_PAD_BYTES = 384; // 3072-bit prime (768 hex chars)

function getSubtle(): SubtleCrypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error(
      'Web Crypto API is unavailable over plain HTTP on LAN IPs. Open via HTTPS or localhost.'
    );
  }
  return globalThis.crypto.subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function randomHex(byteLen = 32): string {
  const buf = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function bytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.length === 0 ? 0n : BigInt(`0x${bytesToHex(bytes)}`);
}

export function bigIntToHex(value: bigint, minHexLen = 0): string {
  const raw = value.toString(16);
  return minHexLen > 0 ? raw.padStart(minHexLen, '0') : raw;
}

export function padBigInt(value: bigint, byteLen = SRP_PAD_BYTES): Uint8Array {
  const hex = bigIntToHex(value, byteLen * 2);
  return hexToBytes(hex.slice(-byteLen * 2));
}

export function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod === 1n) return 0n;
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

export function modSub(a: bigint, b: bigint, mod: bigint): bigint {
  return (((a - b) % mod) + mod) % mod;
}

async function sha256(...chunks: Uint8Array[]): Promise<Uint8Array> {
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const buf = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.length;
  }
  const digest = await getSubtle().digest('SHA-256', toArrayBuffer(buf));
  return new Uint8Array(digest);
}

let cachedK: bigint | null = null;
export async function getSrpMultiplierK(): Promise<bigint> {
  if (cachedK !== null) return cachedK;
  const kBytes = await sha256(padBigInt(SRP_N), padBigInt(SRP_G));
  cachedK = bytesToBigInt(kBytes) % SRP_N;
  return cachedK;
}

export async function deriveSrpPrivateX(
  username: string,
  password: string,
  srpSaltHex: string
): Promise<bigint> {
  const subtle = getSubtle();
  const normalized = username.trim().toLowerCase();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(
        new TextEncoder().encode(`outpostchat-srp-v1:${normalized}:${srpSaltHex.toLowerCase()}`)
      ),
      iterations: 100_000,
    },
    baseKey,
    256
  );
  const x = bytesToBigInt(new Uint8Array(bits)) % SRP_N;
  return x === 0n ? 1n : x;
}

export async function createSrpEnrollment(
  username: string,
  password: string
): Promise<{ srpSalt: string; srpVerifier: string }> {
  const srpSalt = randomHex(16);
  const x = await deriveSrpPrivateX(username, password, srpSalt);
  const v = modPow(SRP_G, x, SRP_N);
  return {
    srpSalt,
    srpVerifier: bigIntToHex(v, SRP_PAD_BYTES * 2),
  };
}

export async function startClientSrpLogin(): Promise<{ a: bigint; AHex: string }> {
  const a = bytesToBigInt(hexToBytes(randomHex(32)));
  const A = modPow(SRP_G, a, SRP_N);
  return {
    a,
    AHex: bigIntToHex(A, SRP_PAD_BYTES * 2),
  };
}

async function computeSrpM1M2(params: {
  username: string;
  srpSaltHex: string;
  A: bigint;
  B: bigint;
  K: Uint8Array;
}): Promise<{ M1Hex: string; M2Hex: string }> {
  const { username, srpSaltHex, A, B, K } = params;
  const hN = await sha256(padBigInt(SRP_N));
  const hG = await sha256(padBigInt(SRP_G));
  const xorNg = new Uint8Array(hN.length);
  for (let i = 0; i < hN.length; i++) {
    xorNg[i] = hN[i] ^ hG[i];
  }
  const hUser = await sha256(new TextEncoder().encode(username.trim().toLowerCase()));
  const saltBytes = hexToBytes(srpSaltHex);
  const aPad = padBigInt(A);
  const bPad = padBigInt(B);
  const m1 = await sha256(xorNg, hUser, saltBytes, aPad, bPad, K);
  const m2 = await sha256(aPad, m1, K);
  return {
    M1Hex: bytesToHex(m1),
    M2Hex: bytesToHex(m2),
  };
}

export async function finishClientSrpLogin(params: {
  username: string;
  password: string;
  srpSaltHex: string;
  a: bigint;
  AHex: string;
  BHex: string;
}): Promise<{ M1Hex: string; expectedM2Hex: string }> {
  const A = BigInt(`0x${params.AHex}`);
  const B = BigInt(`0x${params.BHex}`);
  if (B % SRP_N === 0n) {
    throw new Error('Invalid SRP server ephemeral value B');
  }
  const uBytes = await sha256(padBigInt(A), padBigInt(B));
  const u = bytesToBigInt(uBytes);
  if (u === 0n) {
    throw new Error('Invalid SRP scrambling parameter u');
  }

  const k = await getSrpMultiplierK();
  const x = await deriveSrpPrivateX(params.username, params.password, params.srpSaltHex);
  const gx = modPow(SRP_G, x, SRP_N);
  const base = modSub(B, (k * gx) % SRP_N, SRP_N);
  const exp = aPlusUx(params.a, u, x);
  const S = modPow(base, exp, SRP_N);
  const K = await sha256(padBigInt(S));

  const { M1Hex, M2Hex } = await computeSrpM1M2({
    username: params.username,
    srpSaltHex: params.srpSaltHex,
    A,
    B,
    K,
  });
  return { M1Hex, expectedM2Hex: M2Hex };
}

function aPlusUx(a: bigint, u: bigint, x: bigint): bigint {
  return a + u * x;
}

export async function createServerSrpChallenge(
  srpVerifierHex: string
): Promise<{ bHex: string; BHex: string }> {
  const v = BigInt(`0x${srpVerifierHex}`);
  const k = await getSrpMultiplierK();
  const b = bytesToBigInt(hexToBytes(randomHex(32)));
  const B = (k * v + modPow(SRP_G, b, SRP_N)) % SRP_N;
  return {
    bHex: bigIntToHex(b, 64),
    BHex: bigIntToHex(B, SRP_PAD_BYTES * 2),
  };
}

export async function computeServerSrpProofs(params: {
  username: string;
  srpSaltHex: string;
  srpVerifierHex: string;
  AHex: string;
  bHex: string;
  BHex: string;
}): Promise<{ M1Hex: string; M2Hex: string }> {
  const A = BigInt(`0x${params.AHex}`);
  const B = BigInt(`0x${params.BHex}`);
  const b = BigInt(`0x${params.bHex}`);
  const v = BigInt(`0x${params.srpVerifierHex}`);

  if (A % SRP_N === 0n) {
    throw new Error('Invalid SRP client ephemeral value A');
  }
  const uBytes = await sha256(padBigInt(A), padBigInt(B));
  const u = bytesToBigInt(uBytes);
  if (u === 0n) {
    throw new Error('Invalid SRP scrambling parameter u');
  }

  const avu = (A * modPow(v, u, SRP_N)) % SRP_N;
  const S = modPow(avu, b, SRP_N);
  const K = await sha256(padBigInt(S));

  return computeSrpM1M2({
    username: params.username,
    srpSaltHex: params.srpSaltHex,
    A,
    B,
    K,
  });
}

/**
 * Full 3-step client SRP-6a exchange:
 * 1. GET /api/auth/challenge?username=... (mandatory single-use username-bound nonce)
 * 2. POST /api/auth/login-init -> returns { srpSalt, B, srpSessionToken }
 * 3. Computes M1 & expectedM2 locally (password never leaves browser)
 */
export async function prepareSrpProof(
  username: string,
  password: string,
  fetchJson: <T>(url: string, init?: RequestInit) => Promise<T>
): Promise<{ A: string; M1: string; srpSessionToken: string; expectedM2: string }> {
  const cleanUser = username.trim().toLowerCase();
  const chal = await fetchJson<{ challengeToken: string }>(
    `/api/auth/challenge?username=${encodeURIComponent(cleanUser)}`
  );
  const { a, AHex } = await startClientSrpLogin();
  const initRes = await fetchJson<{
    srpSalt: string;
    B: string;
    srpSessionToken: string;
  }>('/api/auth/login-init', {
    method: 'POST',
    body: JSON.stringify({
      username: cleanUser,
      A: AHex,
      challengeToken: chal.challengeToken,
    }),
  });
  const { M1Hex, expectedM2Hex } = await finishClientSrpLogin({
    username: cleanUser,
    password,
    srpSaltHex: initRes.srpSalt,
    a,
    AHex,
    BHex: initRes.B,
  });
  return {
    A: AHex,
    M1: M1Hex,
    srpSessionToken: initRes.srpSessionToken,
    expectedM2: expectedM2Hex,
  };
}
