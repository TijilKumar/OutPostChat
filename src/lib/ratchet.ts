import { ed25519, x25519 } from '@noble/curves/ed25519';
import { fromBase64, randomBytes, toBase64 } from './crypto';

export interface RatchetKeyPair {
  pub: string;
  priv: string;
}

export interface X3dhHeaderExt {
  ekPub: string;
  spkId: number;
  opkId: string | null;
}

export interface RatchetHeader {
  dhPub: string;
  pn: number;
  n: number;
  x3dh?: X3dhHeaderExt;
}

export interface RatchetSessionState {
  DHs: RatchetKeyPair;
  DHr: string | null;
  RK: string;
  CKs: string | null;
  CKr: string | null;
  Ns: number;
  Nr: number;
  PN: number;
  skipped: Record<string, string>;
  pendingX3dh?: X3dhHeaderExt;
  initEkPub?: string;
}

export interface PrekeyBundle {
  userId: string;
  identityPublicKey: string;
  signingPublicKey: string;
  signedPrekeyId: number;
  signedPrekeyPublic: string;
  signedPrekeySignature: string;
  oneTimePrekey: { keyId: string; publicKey: string } | null;
}

const MAX_SKIP = 200;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function generateRatchetKeyPair(): RatchetKeyPair {
  const priv = x25519.utils.randomPrivateKey();
  const pub = x25519.getPublicKey(priv);
  const pair = { pub: toBase64(pub), priv: toBase64(priv) };
  priv.fill(0);
  return pair;
}

export function generateSignedPrekey(
  signingPrivateKeyBase64: string,
  keyId = Math.floor(Date.now() / 1000)
): {
  keyId: number;
  publicKey: string;
  privateKey: string;
  signature: string;
} {
  const priv = x25519.utils.randomPrivateKey();
  const pub = x25519.getPublicKey(priv);
  const publicKey = toBase64(pub);
  const privateKey = toBase64(priv);
  priv.fill(0);
  const sig = ed25519.sign(
    utf8(`spk:${keyId}:${publicKey}`),
    fromBase64(signingPrivateKeyBase64)
  );
  return {
    keyId,
    publicKey,
    privateKey,
    signature: toBase64(sig),
  };
}

export function generateOneTimePrekeys(count = 10): Array<{
  keyId: string;
  publicKey: string;
  privateKey: string;
}> {
  const batch: Array<{ keyId: string; publicKey: string; privateKey: string }> = [];
  for (let i = 0; i < count; i++) {
    const priv = x25519.utils.randomPrivateKey();
    const pub = x25519.getPublicKey(priv);
    batch.push({
      keyId: toBase64(randomBytes(8)).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || `opk${i}`,
      publicKey: toBase64(pub),
      privateKey: toBase64(priv),
    });
    priv.fill(0);
  }
  return batch;
}

async function hkdfBits(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  byteLength: number
): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(ikm),
    'HKDF',
    false,
    ['deriveBits']
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(utf8(info)),
    },
    key,
    byteLength * 8
  );
  return new Uint8Array(bits);
}

async function kdfRootKey(
  rkBytes: Uint8Array,
  dhOutBytes: Uint8Array
): Promise<{ nextRk: Uint8Array; nextCk: Uint8Array }> {
  const out = await hkdfBits(dhOutBytes, rkBytes, 'OutPostChat-DR-Root-v3', 64);
  return {
    nextRk: out.slice(0, 32),
    nextCk: out.slice(32, 64),
  };
}

async function kdfChainKey(ckBytes: Uint8Array): Promise<{
  nextCk: Uint8Array;
  msgKey: Uint8Array;
}> {
  const hmacKey = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(ckBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const [mkBuf, ckBuf] = await Promise.all([
    globalThis.crypto.subtle.sign('HMAC', hmacKey, toArrayBuffer(new Uint8Array([0x01]))),
    globalThis.crypto.subtle.sign('HMAC', hmacKey, toArrayBuffer(new Uint8Array([0x02]))),
  ]);
  return {
    msgKey: new Uint8Array(mkBuf),
    nextCk: new Uint8Array(ckBuf),
  };
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

/**
 * Initiator X3DH + Double Ratchet session creation.
 * Verifies peer's signed prekey signature before deriving the root secret.
 */
export async function initSenderRatchetSession(params: {
  myIdentityPrivateKeyBase64: string;
  peerBundle: PrekeyBundle;
}): Promise<RatchetSessionState> {
  const { myIdentityPrivateKeyBase64, peerBundle } = params;

  const spkValid = ed25519.verify(
    fromBase64(peerBundle.signedPrekeySignature),
    utf8(`spk:${peerBundle.signedPrekeyId}:${peerBundle.signedPrekeyPublic}`),
    fromBase64(peerBundle.signingPublicKey)
  );
  if (!spkValid) {
    throw new Error('Peer signed prekey Ed25519 signature verification failed');
  }

  const ikA = fromBase64(myIdentityPrivateKeyBase64);
  const ikB = fromBase64(peerBundle.identityPublicKey);
  const spkB = fromBase64(peerBundle.signedPrekeyPublic);
  const ekA = x25519.utils.randomPrivateKey();
  const ekAPub = toBase64(x25519.getPublicKey(ekA));

  const dh1 = x25519.getSharedSecret(ikA, spkB);
  const dh2 = x25519.getSharedSecret(ekA, ikB);
  const dh3 = x25519.getSharedSecret(ekA, spkB);
  const dh4 = peerBundle.oneTimePrekey
    ? x25519.getSharedSecret(ekA, fromBase64(peerBundle.oneTimePrekey.publicKey))
    : new Uint8Array(0);

  ikA.fill(0);
  ekA.fill(0);

  const ikm = concatBytes(dh1, dh2, dh3, dh4);
  dh1.fill(0);
  dh2.fill(0);
  dh3.fill(0);
  dh4.fill(0);

  const sk = await hkdfBits(ikm, new Uint8Array(32), 'OutPostChat-X3DH-v3', 32);
  ikm.fill(0);

  const dhs = generateRatchetKeyPair();
  const dhsPriv = fromBase64(dhs.priv);
  const dhStep = x25519.getSharedSecret(dhsPriv, spkB);
  dhsPriv.fill(0);

  const { nextRk, nextCk } = await kdfRootKey(sk, dhStep);
  sk.fill(0);
  dhStep.fill(0);

  const state: RatchetSessionState = {
    DHs: dhs,
    DHr: peerBundle.signedPrekeyPublic,
    RK: toBase64(nextRk),
    CKs: toBase64(nextCk),
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skipped: {},
    pendingX3dh: {
      ekPub: ekAPub,
      spkId: peerBundle.signedPrekeyId,
      opkId: peerBundle.oneTimePrekey?.keyId ?? null,
    },
  };
  nextRk.fill(0);
  nextCk.fill(0);
  return state;
}

/**
 * Responder X3DH + Double Ratchet session initialization from incoming message header.
 */
export async function initResponderRatchetSession(params: {
  myIdentityPrivateKeyBase64: string;
  mySignedPrekeyPrivateKeyBase64: string;
  mySignedPrekeyPublicKeyBase64: string;
  myOneTimePrekeyPrivateKeyBase64: string | null;
  peerIdentityPublicKeyBase64: string;
  x3dh: X3dhHeaderExt;
}): Promise<RatchetSessionState> {
  const ikB = fromBase64(params.myIdentityPrivateKeyBase64);
  const spkB = fromBase64(params.mySignedPrekeyPrivateKeyBase64);
  const ikA = fromBase64(params.peerIdentityPublicKeyBase64);
  const ekA = fromBase64(params.x3dh.ekPub);

  const dh1 = x25519.getSharedSecret(spkB, ikA);
  const dh2 = x25519.getSharedSecret(ikB, ekA);
  const dh3 = x25519.getSharedSecret(spkB, ekA);
  let dh4: Uint8Array = new Uint8Array(0);
  if (params.myOneTimePrekeyPrivateKeyBase64) {
    const opkB = fromBase64(params.myOneTimePrekeyPrivateKeyBase64);
    dh4 = x25519.getSharedSecret(opkB, ekA);
    opkB.fill(0);
  }

  ikB.fill(0);
  const ikm = concatBytes(dh1, dh2, dh3, dh4);
  dh1.fill(0);
  dh2.fill(0);
  dh3.fill(0);
  dh4.fill(0);

  const sk = await hkdfBits(ikm, new Uint8Array(32), 'OutPostChat-X3DH-v3', 32);
  ikm.fill(0);

  const state: RatchetSessionState = {
    DHs: {
      pub: params.mySignedPrekeyPublicKeyBase64,
      priv: params.mySignedPrekeyPrivateKeyBase64,
    },
    DHr: null,
    RK: toBase64(sk),
    CKs: null,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skipped: {},
    initEkPub: params.x3dh.ekPub,
  };
  sk.fill(0);
  return state;
}

export async function ratchetEncrypt(params: {
  state: RatchetSessionState;
  plaintextBytes: Uint8Array;
  aad: string;
}): Promise<{
  ciphertext: string;
  iv: string;
  nextState: RatchetSessionState;
}> {
  const next: RatchetSessionState = {
    ...params.state,
    skipped: { ...params.state.skipped },
  };
  if (!next.CKs) {
    throw new Error('Sender ratchet chain uninitialized');
  }

  const ckBytes = fromBase64(next.CKs);
  const { nextCk, msgKey } = await kdfChainKey(ckBytes);
  ckBytes.fill(0);

  const header: RatchetHeader = {
    dhPub: next.DHs.pub,
    pn: next.PN,
    n: next.Ns,
    ...(next.pendingX3dh ? { x3dh: next.pendingX3dh } : {}),
  };

  next.CKs = toBase64(nextCk);
  next.Ns += 1;
  nextCk.fill(0);

  const iv = randomBytes(12);
  const aesKey = await globalThis.crypto.subtle.importKey(
    'raw',
    toArrayBuffer(msgKey),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  msgKey.fill(0);

  const headerBytes = utf8(JSON.stringify(header));
  const fullAad = utf8(`${params.aad}|${toBase64(headerBytes)}`);
  const ctBuf = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(fullAad),
    },
    aesKey,
    toArrayBuffer(params.plaintextBytes)
  );

  const ciphertext = `v3:${toBase64(headerBytes)}:${toBase64(new Uint8Array(ctBuf))}`;
  return {
    ciphertext,
    iv: toBase64(iv),
    nextState: next,
  };
}

async function skipMessageKeys(
  state: RatchetSessionState,
  until: number
): Promise<void> {
  if (state.Nr + MAX_SKIP < until) {
    throw new Error('Too many skipped messages in Double Ratchet');
  }
  if (!state.CKr || !state.DHr) return;

  let ck = fromBase64(state.CKr);
  while (state.Nr < until) {
    const { nextCk, msgKey } = await kdfChainKey(ck);
    ck.fill(0);
    ck = nextCk;
    state.skipped[`${state.DHr}:${state.Nr}`] = toBase64(msgKey);
    msgKey.fill(0);
    state.Nr += 1;
  }
  state.CKr = toBase64(ck);
  ck.fill(0);

  // Enforce bounded skipped key cache
  const keys = Object.keys(state.skipped);
  if (keys.length > MAX_SKIP) {
    for (const k of keys.slice(0, keys.length - MAX_SKIP)) {
      delete state.skipped[k];
    }
  }
}

export function parseRatchetHeader(ciphertext: string): {
  header: RatchetHeader;
  headerB64: string;
  ctB64: string;
} {
  const parts = ciphertext.split(':');
  if (parts.length !== 3 || parts[0] !== 'v3') {
    throw new Error('Invalid v3 Double Ratchet ciphertext format');
  }
  const [, headerB64, ctB64] = parts;
  const header = JSON.parse(new TextDecoder().decode(fromBase64(headerB64))) as RatchetHeader;
  return { header, headerB64, ctB64 };
}

export async function ratchetDecrypt(params: {
  state: RatchetSessionState;
  ciphertext: string;
  iv: string;
  aad: string;
}): Promise<{
  plaintextBytes: Uint8Array;
  nextState: RatchetSessionState;
}> {
  const { header, headerB64, ctB64 } = parseRatchetHeader(params.ciphertext);
  const next: RatchetSessionState = {
    ...params.state,
    skipped: { ...params.state.skipped },
  };
  const fullAad = utf8(`${params.aad}|${headerB64}`);

  const decryptWithMsgKey = async (msgKeyBytes: Uint8Array): Promise<Uint8Array> => {
    const aesKey = await globalThis.crypto.subtle.importKey(
      'raw',
      toArrayBuffer(msgKeyBytes),
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const plainBuf = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(fromBase64(params.iv)),
        additionalData: toArrayBuffer(fullAad),
      },
      aesKey,
      toArrayBuffer(fromBase64(ctB64))
    );
    return new Uint8Array(plainBuf);
  };

  // 1. Check skipped keys for out-of-order delivery (and delete immediately)
  const skipKeyId = `${header.dhPub}:${header.n}`;
  if (next.skipped[skipKeyId]) {
    const mk = fromBase64(next.skipped[skipKeyId]);
    delete next.skipped[skipKeyId];
    try {
      const plaintextBytes = await decryptWithMsgKey(mk);
      return { plaintextBytes, nextState: next };
    } finally {
      mk.fill(0);
    }
  }

  // 2. DH Ratchet Step when sender advertises a new ratchet public key
  if (header.dhPub !== next.DHr) {
    await skipMessageKeys(next, header.pn);
    next.PN = next.Ns;
    next.Ns = 0;
    next.Nr = 0;
    next.DHr = header.dhPub;
    delete next.pendingX3dh;

    const rkBytes1 = fromBase64(next.RK);
    const oldDhsPriv = fromBase64(next.DHs.priv);
    const dhRecv = x25519.getSharedSecret(oldDhsPriv, fromBase64(next.DHr));
    oldDhsPriv.fill(0);
    const recvStep = await kdfRootKey(rkBytes1, dhRecv);
    rkBytes1.fill(0);
    dhRecv.fill(0);

    next.CKr = toBase64(recvStep.nextCk);
    recvStep.nextCk.fill(0);

    // Rotate own DH ratchet keypair and delete old private key
    next.DHs = generateRatchetKeyPair();
    const newDhsPriv = fromBase64(next.DHs.priv);
    const dhSend = x25519.getSharedSecret(newDhsPriv, fromBase64(next.DHr));
    newDhsPriv.fill(0);
    const sendStep = await kdfRootKey(recvStep.nextRk, dhSend);
    recvStep.nextRk.fill(0);
    dhSend.fill(0);

    next.RK = toBase64(sendStep.nextRk);
    next.CKs = toBase64(sendStep.nextCk);
    sendStep.nextRk.fill(0);
    sendStep.nextCk.fill(0);
  }

  await skipMessageKeys(next, header.n);
  if (!next.CKr) {
    throw new Error('Receiving ratchet chain missing');
  }

  const ckBytes = fromBase64(next.CKr);
  const { nextCk, msgKey } = await kdfChainKey(ckBytes);
  ckBytes.fill(0);
  next.CKr = toBase64(nextCk);
  next.Nr += 1;
  nextCk.fill(0);

  try {
    const plaintextBytes = await decryptWithMsgKey(msgKey);
    return { plaintextBytes, nextState: next };
  } finally {
    msgKey.fill(0);
  }
}
