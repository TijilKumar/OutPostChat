import { ed25519, x25519 } from '@noble/curves/ed25519';
import { argon2idAsync } from '@noble/hashes/argon2';
import type {
  DecryptedMessagePayload,
  DecryptedPrivateKeys,
  EncryptedMessageRecord,
} from '../types';

const KDF_PARAMS = {
  m: 16384, // 16 MiB (responsive in browser, strong against GPU brute-force)
  t: 3,
  p: 1,
  dkLen: 32,
} as const;

interface EncryptedKeyEnvelope {
  v: 1;
  alg: 'argon2id-aes256gcm';
  iv: string;
  ct: string;
  params: typeof KDF_PARAMS;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return buf;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(data));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getSubtle(): SubtleCrypto {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    throw new Error(
      'Web Crypto API is unavailable over plain HTTP on LAN IPs. Open via HTTPS (https://...) or localhost.'
    );
  }
  return globalThis.crypto.subtle;
}

/**
 * Derives a domain-separated client authentication proof so the raw password
 * never leaves the browser. The server hashes this proof again with Argon2id.
 */
export async function deriveAuthProof(username: string, password: string): Promise<string> {
  const subtle = getSubtle();
  const normalized = username.trim().toLowerCase();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(utf8Bytes(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: toArrayBuffer(utf8Bytes(`outpostchat-auth-v1:${normalized}`)),
      iterations: 100_000,
    },
    baseKey,
    256
  );
  return toBase64(new Uint8Array(bits));
}

async function deriveKekFromPassword(
  password: string,
  salt: Uint8Array,
  params: { m: number; t: number; p: number; dkLen: number } = KDF_PARAMS
): Promise<CryptoKey> {
  const derived = await argon2idAsync(utf8Bytes(password), salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: params.dkLen,
  });
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(derived),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Wraps an existing X25519 + Ed25519 keypair bundle with Argon2id + AES-256-GCM.
 */
export async function wrapPrivateKeysWithPassword(
  privateKeys: DecryptedPrivateKeys,
  password: string
): Promise<{
  encryptedPrivateKeys: string;
  keySalt: string;
}> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const kek = await deriveKekFromPassword(password, salt, KDF_PARAMS);

  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    kek,
    toArrayBuffer(utf8Bytes(JSON.stringify(privateKeys)))
  );

  const envelope: EncryptedKeyEnvelope = {
    v: 1,
    alg: 'argon2id-aes256gcm',
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ciphertextBuf)),
    params: KDF_PARAMS,
  };

  return {
    encryptedPrivateKeys: JSON.stringify(envelope),
    keySalt: toBase64(salt),
  };
}

/**
 * Generates X25519 identity/exchange + Ed25519 signing keypairs in browser,
 * then encrypts the private keys with an Argon2id-derived KEK using AES-256-GCM.
 */
export async function generateUserKeyBundle(password: string): Promise<{
  identityPublicKey: string;
  signingPublicKey: string;
  encryptedPrivateKeys: string;
  keySalt: string;
  privateKeys: DecryptedPrivateKeys;
}> {
  const identityPriv = x25519.utils.randomPrivateKey();
  const identityPub = x25519.getPublicKey(identityPriv);

  const signingPriv = ed25519.utils.randomPrivateKey();
  const signingPub = ed25519.getPublicKey(signingPriv);

  const privateKeys: DecryptedPrivateKeys = {
    identityPrivateKey: toBase64(identityPriv),
    signingPrivateKey: toBase64(signingPriv),
  };

  const wrapped = await wrapPrivateKeysWithPassword(privateKeys, password);

  return {
    identityPublicKey: toBase64(identityPub),
    signingPublicKey: toBase64(signingPub),
    encryptedPrivateKeys: wrapped.encryptedPrivateKeys,
    keySalt: wrapped.keySalt,
    privateKeys,
  };
}

/**
 * Decrypts the user's private keys locally using their password and stored salt.
 */
export async function unlockPrivateKeys(
  password: string,
  keySaltBase64: string,
  encryptedPrivateKeysJson: string
): Promise<DecryptedPrivateKeys> {
  const envelope = JSON.parse(encryptedPrivateKeysJson) as EncryptedKeyEnvelope;
  if (envelope.v !== 1 || envelope.alg !== 'argon2id-aes256gcm') {
    throw new Error('Unsupported encrypted key envelope format');
  }
  const salt = fromBase64(keySaltBase64);
  const iv = fromBase64(envelope.iv);
  const ct = fromBase64(envelope.ct);

  const p = envelope.params ?? KDF_PARAMS;
  const safeParams = {
    m: Math.min(65536, Math.max(4096, Number(p.m) || KDF_PARAMS.m)),
    t: Math.min(10, Math.max(1, Number(p.t) || KDF_PARAMS.t)),
    p: Math.min(4, Math.max(1, Number(p.p) || KDF_PARAMS.p)),
    dkLen: 32 as const,
  };

  const kek = await deriveKekFromPassword(password, salt, safeParams);
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    kek,
    toArrayBuffer(ct)
  );
  const parsed = JSON.parse(bytesToUtf8(new Uint8Array(plainBuf))) as DecryptedPrivateKeys;
  if (!parsed.identityPrivateKey || !parsed.signingPrivateKey) {
    throw new Error('Corrupted private key payload');
  }
  return parsed;
}

/**
 * Re-encrypts private keys when a user changes their password (optional rotation).
 */
export async function rewrapPrivateKeys(
  privateKeys: DecryptedPrivateKeys,
  newPassword: string
): Promise<{ encryptedPrivateKeys: string; keySalt: string }> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const kek = await deriveKekFromPassword(newPassword, salt, KDF_PARAMS);
  const ciphertextBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    kek,
    toArrayBuffer(utf8Bytes(JSON.stringify(privateKeys)))
  );
  const envelope: EncryptedKeyEnvelope = {
    v: 1,
    alg: 'argon2id-aes256gcm',
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ciphertextBuf)),
    params: KDF_PARAMS,
  };
  return {
    encryptedPrivateKeys: JSON.stringify(envelope),
    keySalt: toBase64(salt),
  };
}

/**
 * Derives a shared 256-bit AES-GCM conversation key via X25519 + HKDF-SHA256.
 */
export async function deriveConversationKey(
  myIdentityPrivateKeyBase64: string,
  peerIdentityPublicKeyBase64: string,
  userIdA: string,
  userIdB: string
): Promise<CryptoKey> {
  const sharedSecret = x25519.getSharedSecret(
    fromBase64(myIdentityPrivateKeyBase64),
    fromBase64(peerIdentityPublicKeyBase64)
  );

  const sortedIds = [userIdA, userIdB].sort().join(':');
  const ikm = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(sharedSecret),
    'HKDF',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(utf8Bytes(sortedIds)),
      info: toArrayBuffer(utf8Bytes('OutPostChat-Conversation-AES256GCM-v1')),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Computes a deterministic 60-digit (12 x 5-digit) E2EE Safety Number fingerprint
 * from both participants' public identity & signing keys.
 */
export async function computeSafetyNumber(
  userA: { id: string; identityPublicKey: string; signingPublicKey: string },
  userB: { id: string; identityPublicKey: string; signingPublicKey: string }
): Promise<string[]> {
  const ordered = [userA, userB].sort((a, b) => a.id.localeCompare(b.id));
  const material = ordered
    .map((u) => `${u.id}|${u.identityPublicKey}|${u.signingPublicKey}`)
    .join('::');
  const hash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(utf8Bytes(material)))
  );
  const blocks: string[] = [];
  for (let i = 0; i < 12; i++) {
    const idx = (i * 2) % (hash.length - 2);
    const val = ((hash[idx] << 16) | (hash[idx + 1] << 8) | hash[idx + 2]) % 100000;
    blocks.push(val.toString().padStart(5, '0'));
  }
  return blocks;
}

async function deriveV2WrapKey(
  sharedSecretA: Uint8Array,
  sharedSecretB: Uint8Array,
  aad: string,
  infoLabel: string
): Promise<CryptoKey> {
  const combined = new Uint8Array(sharedSecretA.length + sharedSecretB.length);
  combined.set(sharedSecretA, 0);
  combined.set(sharedSecretB, sharedSecretA.length);
  try {
    const ikm = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(combined),
      'HKDF',
      false,
      ['deriveKey']
    );
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(utf8Bytes(aad)),
        info: toArrayBuffer(utf8Bytes(infoLabel)),
      },
      ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  } finally {
    combined.fill(0);
  }
}

async function wrapRawAesKey(wrapKey: CryptoKey, rawMsgKey: Uint8Array, aad: string): Promise<string> {
  const wrapIv = randomBytes(12);
  const ctBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(wrapIv),
      additionalData: toArrayBuffer(utf8Bytes(aad)),
    },
    wrapKey,
    toArrayBuffer(rawMsgKey)
  );
  const ctBytes = new Uint8Array(ctBuf);
  const out = new Uint8Array(wrapIv.length + ctBytes.length);
  out.set(wrapIv, 0);
  out.set(ctBytes, wrapIv.length);
  return toBase64(out);
}

async function unwrapRawAesKey(wrapKey: CryptoKey, packedB64: string, aad: string): Promise<Uint8Array> {
  const packed = fromBase64(packedB64);
  if (packed.length <= 12) {
    throw new Error('Invalid wrapped key length');
  }
  const wrapIv = packed.subarray(0, 12);
  const ctBytes = packed.subarray(12);
  const plainBuf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(wrapIv),
      additionalData: toArrayBuffer(utf8Bytes(aad)),
    },
    wrapKey,
    toArrayBuffer(ctBytes)
  );
  return new Uint8Array(plainBuf);
}

export async function encryptMessageEnvelope(params: {
  conversationKey: CryptoKey;
  signingPrivateKeyBase64: string;
  conversationId: string;
  senderId: string;
  clientMsgId: string;
  payload: DecryptedMessagePayload;
  myIdentityPrivateKeyBase64?: string;
  peerIdentityPublicKeyBase64?: string;
}): Promise<{
  ciphertext: string;
  iv: string;
  aad: string;
  signature: string;
}> {
  const {
    conversationKey,
    signingPrivateKeyBase64,
    conversationId,
    senderId,
    clientMsgId,
    payload,
    myIdentityPrivateKeyBase64,
    peerIdentityPublicKeyBase64,
  } = params;

  const iv = randomBytes(12);
  const aad = `${conversationId}:${senderId}:${clientMsgId}`;
  const plaintext = utf8Bytes(JSON.stringify(payload));
  let ciphertext: string;

  if (myIdentityPrivateKeyBase64 && peerIdentityPublicKeyBase64) {
    const msgKeyRaw = randomBytes(32);
    const ephPriv = x25519.utils.randomPrivateKey();
    const myPriv = fromBase64(myIdentityPrivateKeyBase64);
    const peerPub = fromBase64(peerIdentityPublicKeyBase64);
    const myPub = x25519.getPublicKey(myPriv);
    const ephPub = x25519.getPublicKey(ephPriv);

    const sStaticPeer = x25519.getSharedSecret(myPriv, peerPub);
    const sEphPeer = x25519.getSharedSecret(ephPriv, peerPub);
    const sStaticSelf = x25519.getSharedSecret(myPriv, myPub);
    const sEphSelf = x25519.getSharedSecret(ephPriv, myPub);

    // Zeroize ephemeral & identity private bytes immediately after ECDH
    ephPriv.fill(0);
    myPriv.fill(0);

    try {
      const [wrapKeyPeer, wrapKeySelf, msgAesKey] = await Promise.all([
        deriveV2WrapKey(sStaticPeer, sEphPeer, aad, 'OutPostChat-WrapPeer-v2'),
        deriveV2WrapKey(sStaticSelf, sEphSelf, aad, 'OutPostChat-WrapSelf-v2'),
        crypto.subtle.importKey(
          'raw',
          toArrayBuffer(msgKeyRaw),
          { name: 'AES-GCM', length: 256 },
          false,
          ['encrypt']
        ),
      ]);

      const [wrapPeerB64, wrapSelfB64, ctBuf] = await Promise.all([
        wrapRawAesKey(wrapKeyPeer, msgKeyRaw, aad),
        wrapRawAesKey(wrapKeySelf, msgKeyRaw, aad),
        crypto.subtle.encrypt(
          {
            name: 'AES-GCM',
            iv: toArrayBuffer(iv),
            additionalData: toArrayBuffer(utf8Bytes(aad)),
          },
          msgAesKey,
          toArrayBuffer(plaintext)
        ),
      ]);

      ciphertext = `v2:${toBase64(ephPub)}:${wrapPeerB64}:${wrapSelfB64}:${toBase64(new Uint8Array(ctBuf))}`;
    } finally {
      msgKeyRaw.fill(0);
      sStaticPeer.fill(0);
      sEphPeer.fill(0);
      sStaticSelf.fill(0);
      sEphSelf.fill(0);
    }
  } else {
    const ctBuf = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(utf8Bytes(aad)),
      },
      conversationKey,
      toArrayBuffer(plaintext)
    );
    ciphertext = toBase64(new Uint8Array(ctBuf));
  }

  const ivB64 = toBase64(iv);
  const signedContent = utf8Bytes(`${aad}|${ivB64}|${ciphertext}`);
  const sigBytes = ed25519.sign(signedContent, fromBase64(signingPrivateKeyBase64));

  return {
    ciphertext,
    iv: ivB64,
    aad,
    signature: toBase64(sigBytes),
  };
}

export async function decryptMessageEnvelope(params: {
  conversationKey: CryptoKey;
  senderSigningPublicKeyBase64: string;
  myIdentityPrivateKeyBase64?: string;
  senderIdentityPublicKeyBase64?: string;
  record: Pick<
    EncryptedMessageRecord,
    'conversationId' | 'senderId' | 'clientMsgId' | 'ciphertext' | 'iv' | 'aad' | 'signature'
  >;
}): Promise<{ payload: DecryptedMessagePayload; signatureValid: boolean }> {
  const {
    conversationKey,
    senderSigningPublicKeyBase64,
    myIdentityPrivateKeyBase64,
    senderIdentityPublicKeyBase64,
    record,
  } = params;

  const expectedAad = `${record.conversationId}:${record.senderId}:${record.clientMsgId}`;
  if (record.aad !== expectedAad) {
    throw new Error('AAD binding mismatch — possible ciphertext relocation');
  }

  const signedContent = utf8Bytes(`${record.aad}|${record.iv}|${record.ciphertext}`);
  const signatureValid = ed25519.verify(
    fromBase64(record.signature),
    signedContent,
    fromBase64(senderSigningPublicKeyBase64)
  );

  if (!signatureValid) {
    throw new Error('Ed25519 message signature verification failed');
  }

  let plainBuf: ArrayBuffer;

  if (record.ciphertext.startsWith('v2:')) {
    if (!myIdentityPrivateKeyBase64 || !senderIdentityPublicKeyBase64) {
      throw new Error('Missing identity key context for v2 ephemeral envelope');
    }
    const segments = record.ciphertext.split(':');
    if (segments.length !== 5) {
      throw new Error('Malformed v2 encrypted envelope');
    }
    const [, ephPubB64, wrapPeerB64, wrapSelfB64, ctB64] = segments;

    const myPriv = fromBase64(myIdentityPrivateKeyBase64);
    const myPub = x25519.getPublicKey(myPriv);
    const senderPub = fromBase64(senderIdentityPublicKeyBase64);
    const ephPub = fromBase64(ephPubB64);

    const sStaticPeer = x25519.getSharedSecret(myPriv, senderPub);
    const sEph = x25519.getSharedSecret(myPriv, ephPub);
    const sStaticSelf = x25519.getSharedSecret(myPriv, myPub);
    myPriv.fill(0);

    let msgKeyRaw: Uint8Array | null = null;
    try {
      try {
        const wrapKeyPeer = await deriveV2WrapKey(
          sStaticPeer,
          sEph,
          record.aad,
          'OutPostChat-WrapPeer-v2'
        );
        msgKeyRaw = await unwrapRawAesKey(wrapKeyPeer, wrapPeerB64, record.aad);
      } catch {
        const wrapKeySelf = await deriveV2WrapKey(
          sStaticSelf,
          sEph,
          record.aad,
          'OutPostChat-WrapSelf-v2'
        );
        msgKeyRaw = await unwrapRawAesKey(wrapKeySelf, wrapSelfB64, record.aad);
      }

      const msgAesKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(msgKeyRaw),
        { name: 'AES-GCM', length: 256 },
        false,
        ['decrypt']
      );
      plainBuf = await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: toArrayBuffer(fromBase64(record.iv)),
          additionalData: toArrayBuffer(utf8Bytes(record.aad)),
        },
        msgAesKey,
        toArrayBuffer(fromBase64(ctB64))
      );
    } finally {
      msgKeyRaw?.fill(0);
      sStaticPeer.fill(0);
      sEph.fill(0);
      sStaticSelf.fill(0);
    }
  } else {
    plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(fromBase64(record.iv)),
        additionalData: toArrayBuffer(utf8Bytes(record.aad)),
      },
      conversationKey,
      toArrayBuffer(fromBase64(record.ciphertext))
    );
  }

  const payload = JSON.parse(bytesToUtf8(new Uint8Array(plainBuf))) as DecryptedMessagePayload;
  return { payload, signatureValid };
}

/**
 * Encrypts raw file bytes with a fresh per-file 256-bit AES-GCM key.
 */
export async function encryptMediaBytes(plainBytes: Uint8Array): Promise<{
  encryptedBytes: Uint8Array;
  fileKeyBase64: string;
  fileIvBase64: string;
  sha256: string;
}> {
  const rawKey = randomBytes(32);
  const iv = randomBytes(12);
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(rawKey),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const encryptedBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    key,
    toArrayBuffer(plainBytes)
  );
  const encryptedBytes = new Uint8Array(encryptedBuf);
  const sha256 = await sha256Hex(plainBytes);

  return {
    encryptedBytes,
    fileKeyBase64: toBase64(rawKey),
    fileIvBase64: toBase64(iv),
    sha256,
  };
}

export async function decryptMediaBytes(
  encryptedBytes: Uint8Array,
  fileKeyBase64: string,
  fileIvBase64: string
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(fromBase64(fileKeyBase64)),
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(fromBase64(fileIvBase64)) },
    key,
    toArrayBuffer(encryptedBytes)
  );
  return new Uint8Array(plainBuf);
}

/**
 * Strips all EXIF, GPS, IPTC, and camera metadata from images by re-encoding
 * through an offscreen HTML5 Canvas.
 */
export async function stripImageMetadata(
  file: File,
  maxDimension = 1600,
  quality = 0.88
): Promise<{ blob: Blob; width: number; height: number }> {
  if (file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg')) {
    throw new Error('SVG images are blocked for XSS protection');
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Invalid image format'));
    el.src = dataUrl;
  });

  let { width, height } = img;
  if (width > maxDimension || height > maxDimension) {
    const ratio = Math.min(maxDimension / width, maxDimension / height);
    width = Math.max(1, Math.round(width * ratio));
    height = Math.max(1, Math.round(height * ratio));
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.drawImage(img, 0, 0, width, height);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Image export failed'))),
      'image/webp',
      quality
    );
  });

  return { blob, width, height };
}

/**
 * Encrypts WebRTC SDP / ICE signaling objects using the conversation E2EE key.
 */
export async function encryptSignalingPayload(
  conversationKey: CryptoKey,
  data: unknown
): Promise<{ iv: string; ct: string }> {
  const iv = randomBytes(12);
  const ctBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(iv) },
    conversationKey,
    toArrayBuffer(utf8Bytes(JSON.stringify(data)))
  );
  return {
    iv: toBase64(iv),
    ct: toBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptSignalingPayload<T = unknown>(
  conversationKey: CryptoKey,
  envelope: { iv: string; ct: string }
): Promise<T> {
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: toArrayBuffer(fromBase64(envelope.iv)) },
    conversationKey,
    toArrayBuffer(fromBase64(envelope.ct))
  );
  return JSON.parse(bytesToUtf8(new Uint8Array(plainBuf))) as T;
}

/**
 * Derives a dedicated per-call AES-GCM key for WebRTC Insertable Streams frame E2EE.
 */
export async function deriveCallFrameKey(
  myIdentityPrivateKeyBase64: string,
  peerIdentityPublicKeyBase64: string,
  callId: string
): Promise<CryptoKey> {
  const sharedSecret = x25519.getSharedSecret(
    fromBase64(myIdentityPrivateKeyBase64),
    fromBase64(peerIdentityPublicKeyBase64)
  );
  const ikm = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(sharedSecret),
    'HKDF',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(utf8Bytes(callId)),
      info: toArrayBuffer(utf8Bytes('OutPostChat-WebRTC-Frame-E2EE-v1')),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Generates a fresh 256-bit AES-GCM group key encoded as Base64.
 */
export function generateRawGroupKey(): string {
  return toBase64(randomBytes(32));
}

export async function importGroupAesKey(rawKeyBase64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    toArrayBuffer(fromBase64(rawKeyBase64)),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Wraps a 256-bit group AES key specifically for one recipient member via
 * ephemeral+static X25519 key agreement and Ed25519 sender authentication.
 */
export async function encryptGroupKeyForMember(params: {
  myIdentityPrivateKeyBase64: string;
  mySigningPrivateKeyBase64: string;
  memberIdentityPublicKeyBase64: string;
  groupId: string;
  rawGroupKeyBase64: string;
}): Promise<string> {
  const {
    myIdentityPrivateKeyBase64,
    mySigningPrivateKeyBase64,
    memberIdentityPublicKeyBase64,
    groupId,
    rawGroupKeyBase64,
  } = params;

  const aad = `groupkey:${groupId}`;
  const myPriv = fromBase64(myIdentityPrivateKeyBase64);
  const memberPub = fromBase64(memberIdentityPublicKeyBase64);
  const ephPriv = x25519.utils.randomPrivateKey();
  const ephPub = x25519.getPublicKey(ephPriv);

  const sStatic = x25519.getSharedSecret(myPriv, memberPub);
  const sEph = x25519.getSharedSecret(ephPriv, memberPub);
  myPriv.fill(0);
  ephPriv.fill(0);

  const wrapKey = await deriveV2WrapKey(sStatic, sEph, aad, 'OutPostChat-GroupKey-v1');
  sStatic.fill(0);
  sEph.fill(0);

  const wrapped = await wrapRawAesKey(wrapKey, fromBase64(rawGroupKeyBase64), aad);
  const ephPubB64 = toBase64(ephPub);
  const sig = ed25519.sign(
    utf8Bytes(`${aad}|${ephPubB64}|${wrapped}`),
    fromBase64(mySigningPrivateKeyBase64)
  );
  return `v1gk:${ephPubB64}:${wrapped}:${toBase64(sig)}`;
}

/**
 * Unwraps and verifies a member's encrypted group AES key envelope.
 */
export async function decryptGroupKeyFromMember(params: {
  myIdentityPrivateKeyBase64: string;
  senderIdentityPublicKeyBase64: string;
  senderSigningPublicKeyBase64: string;
  groupId: string;
  wrappedEnvelope: string;
}): Promise<{ rawGroupKeyBase64: string; cryptoKey: CryptoKey }> {
  const {
    myIdentityPrivateKeyBase64,
    senderIdentityPublicKeyBase64,
    senderSigningPublicKeyBase64,
    groupId,
    wrappedEnvelope,
  } = params;

  const parts = wrappedEnvelope.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1gk') {
    throw new Error('Malformed encrypted group key');
  }
  const [, ephPubB64, wrapped, sigB64] = parts;
  const aad = `groupkey:${groupId}`;

  const sigOk = ed25519.verify(
    fromBase64(sigB64),
    utf8Bytes(`${aad}|${ephPubB64}|${wrapped}`),
    fromBase64(senderSigningPublicKeyBase64)
  );
  if (!sigOk) {
    throw new Error('Group key Ed25519 signature verification failed');
  }

  const myPriv = fromBase64(myIdentityPrivateKeyBase64);
  const senderPub = fromBase64(senderIdentityPublicKeyBase64);
  const ephPub = fromBase64(ephPubB64);
  const sStatic = x25519.getSharedSecret(myPriv, senderPub);
  const sEph = x25519.getSharedSecret(myPriv, ephPub);
  myPriv.fill(0);

  const wrapKey = await deriveV2WrapKey(sStatic, sEph, aad, 'OutPostChat-GroupKey-v1');
  sStatic.fill(0);
  sEph.fill(0);

  const rawKeyBytes = await unwrapRawAesKey(wrapKey, wrapped, aad);
  try {
    const rawGroupKeyBase64 = toBase64(rawKeyBytes);
    const cryptoKey = await importGroupAesKey(rawGroupKeyBase64);
    return { rawGroupKeyBase64, cryptoKey };
  } finally {
    rawKeyBytes.fill(0);
  }
}
