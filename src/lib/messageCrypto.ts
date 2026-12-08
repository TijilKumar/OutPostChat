import type {
  AuthSessionUser,
  ConversationSummary,
  DecryptedMessagePayload,
  DecryptedPrivateKeys,
  EncryptedMessageRecord,
} from '../types';
import { apiFetch } from './api';
import {
  decryptMessageEnvelope,
  encryptMessageEnvelope,
  fromBase64,
  toBase64,
} from './crypto';
import { ed25519 } from '@noble/curves/ed25519';
import {
  generateOneTimePrekeys,
  generateSignedPrekey,
  initResponderRatchetSession,
  initSenderRatchetSession,
  parseRatchetHeader,
  ratchetDecrypt,
  ratchetEncrypt,
  type PrekeyBundle,
} from './ratchet';
import {
  cacheDecryptedMessage,
  consumeLocalOneTimePrekey,
  deleteRatchetSession,
  getCachedDecryptedMessage,
  getLocalPrekeys,
  getRatchetSession,
  peekLocalOneTimePrekey,
  saveLocalPrekeys,
  saveRatchetSession,
} from './ratchetStore';

let prekeySyncInFlight: Promise<void> | null = null;
const negativePrekeyCache = new Map<string, number>();
const needsSessionReset = new Set<string>();
const lastGoodDecryptedTs = new Map<string, number>();

function msgCacheKey(clientMsgId: string, iv: string): string {
  return `${clientMsgId}:${iv}`;
}

/**
 * Ratchet state is mutable across messages. Serialize every operation that can
 * read or persist a session so sends, receives, and prefetches cannot overwrite
 * one another with stale state.
 */
const ratchetSessionQueues = new Map<string, Promise<void>>();

async function withRatchetSessionLock<T>(
  userId: string,
  convId: string,
  operation: () => Promise<T>
): Promise<T> {
  const key = `${userId}:${convId}`;
  const previous = ratchetSessionQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  ratchetSessionQueues.set(key, tail);

  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (ratchetSessionQueues.get(key) === tail) {
      ratchetSessionQueues.delete(key);
    }
  }
}

export async function prefetchRatchetSession(params: {
  userId: string;
  identityPrivateKey: string;
  convId: string;
  peerId: string;
}): Promise<void> {
  return withRatchetSessionLock(params.userId, params.convId, () =>
    prefetchRatchetSessionUnlocked(params)
  );
}

async function prefetchRatchetSessionUnlocked(params: {
  userId: string;
  identityPrivateKey: string;
  convId: string;
  peerId: string;
}): Promise<void> {
  const existing = await getRatchetSession(params.userId, params.convId);
  if (existing) return;
  const cachedMiss = negativePrekeyCache.get(params.peerId);
  if (cachedMiss && Date.now() - cachedMiss < 60_000) return;

  try {
    const res = await apiFetch<{ available: boolean; bundle?: PrekeyBundle }>(
      `/api/keys/prekeys?userId=${encodeURIComponent(params.peerId)}`
    );
    if (res.available && res.bundle) {
      const session = await initSenderRatchetSession({
        myIdentityPrivateKeyBase64: params.identityPrivateKey,
        peerBundle: res.bundle,
      });
      await saveRatchetSession(params.userId, params.convId, session);
    } else {
      negativePrekeyCache.set(params.peerId, Date.now());
    }
  } catch {
    // Ignore prefetch errors
  }
}

const PREKEY_SYNC_VERSION = 2;

export async function ensureLocalPrekeysPublished(
  userId: string,
  signingPrivateKeyBase64: string
): Promise<void> {
  if (prekeySyncInFlight) return prekeySyncInFlight;
  prekeySyncInFlight = (async () => {
    try {
      let store = await getLocalPrekeys(userId);
      let needsUpload = false;
      let replaceAll = false;

      if (!store) {
        const spk = generateSignedPrekey(signingPrivateKeyBase64);
        const opks = generateOneTimePrekeys(10);
        const map: Record<string, { keyId: string; publicKey: string; privateKey: string }> = {};
        for (const k of opks) map[k.keyId] = k;
        store = {
          signedPrekey: {
            keyId: spk.keyId,
            publicKey: spk.publicKey,
            privateKey: spk.privateKey,
            signature: spk.signature,
          },
          oneTimePrekeys: map,
          synced: false,
          syncedVersion: PREKEY_SYNC_VERSION,
        };
        await saveLocalPrekeys(userId, store);
        needsUpload = true;
        replaceAll = true;
      } else {
        if (Object.keys(store.oneTimePrekeys).length < 4) {
          const opks = generateOneTimePrekeys(8);
          for (const k of opks) store.oneTimePrekeys[k.keyId] = k;
          store.synced = false;
          await saveLocalPrekeys(userId, store);
          needsUpload = true;
        }
        if (store.syncedVersion !== PREKEY_SYNC_VERSION) {
          replaceAll = true;
          needsUpload = true;
        } else if (store.synced === false) {
          needsUpload = true;
        }
      }

      if (needsUpload && store) {
        await apiFetch('/api/keys/prekeys', {
          method: 'POST',
          body: JSON.stringify({
            signedPrekeyId: store.signedPrekey.keyId,
            signedPrekeyPublic: store.signedPrekey.publicKey,
            signedPrekeySignature: store.signedPrekey.signature,
            replaceAll,
            oneTimePrekeys: Object.values(store.oneTimePrekeys).map((k) => ({
              keyId: k.keyId,
              publicKey: k.publicKey,
            })),
          }),
        });
        store.synced = true;
        store.syncedVersion = PREKEY_SYNC_VERSION;
        await saveLocalPrekeys(userId, store);
      }
    } catch {
      // Non-fatal: falls back to v2 ephemeral encryption if offline/prekeys unavailable
    } finally {
      prekeySyncInFlight = null;
    }
  })();
  return prekeySyncInFlight;
}

export async function encryptForConversation(params: {
  user: AuthSessionUser;
  privateKeys: DecryptedPrivateKeys;
  conv: ConversationSummary;
  convKey: CryptoKey;
  clientMsgId: string;
  payload: DecryptedMessagePayload;
}): Promise<{
  ciphertext: string;
  iv: string;
  aad: string;
  signature: string;
}> {
  return withRatchetSessionLock(params.user.id, params.conv.id, () =>
    encryptForConversationUnlocked(params)
  );
}

async function encryptForConversationUnlocked(params: {
  user: AuthSessionUser;
  privateKeys: DecryptedPrivateKeys;
  conv: ConversationSummary;
  convKey: CryptoKey;
  clientMsgId: string;
  payload: DecryptedMessagePayload;
}): Promise<{
  ciphertext: string;
  iv: string;
  aad: string;
  signature: string;
}> {
  const { user, privateKeys, conv, convKey, clientMsgId, payload } = params;
  if (conv.isGroup) {
    return encryptMessageEnvelope({
      conversationKey: convKey,
      signingPrivateKeyBase64: privateKeys.signingPrivateKey,
      conversationId: conv.id,
      senderId: user.id,
      clientMsgId,
      payload,
    });
  }
  const aad = `${conv.id}:${user.id}:${clientMsgId}`;
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(payload));
  const lockKey = `${user.id}:${conv.id}`;

  if (needsSessionReset.has(lockKey)) {
    await deleteRatchetSession(user.id, conv.id);
    negativePrekeyCache.delete(conv.peer.id);
    needsSessionReset.delete(lockKey);
  }

  let session = await getRatchetSession(user.id, conv.id);
  if (!session) {
    const cachedMiss = negativePrekeyCache.get(conv.peer.id);
    if (!cachedMiss || Date.now() - cachedMiss >= 60_000) {
      try {
        const res = await apiFetch<{ available: boolean; bundle?: PrekeyBundle }>(
          `/api/keys/prekeys?userId=${encodeURIComponent(conv.peer.id)}`
        );
        if (res.available && res.bundle) {
          session = await initSenderRatchetSession({
            myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
            peerBundle: res.bundle,
          });
        } else {
          negativePrekeyCache.set(conv.peer.id, Date.now());
        }
      } catch {
        // Fallback to v2 if prekey fetch fails
      }
    }
  }

  if (session && session.CKs) {
    const { ciphertext, iv, nextState } = await ratchetEncrypt({
      state: session,
      plaintextBytes,
      aad,
    });
    await saveRatchetSession(user.id, conv.id, nextState);
    await cacheDecryptedMessage(user.id, conv.id, msgCacheKey(clientMsgId, iv), payload);

    const signedContent = new TextEncoder().encode(`${aad}|${iv}|${ciphertext}`);
    const sigBytes = ed25519.sign(signedContent, fromBase64(privateKeys.signingPrivateKey));
    return {
      ciphertext,
      iv,
      aad,
      signature: toBase64(sigBytes),
    };
  }

  return encryptMessageEnvelope({
    conversationKey: convKey,
    signingPrivateKeyBase64: privateKeys.signingPrivateKey,
    myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
    peerIdentityPublicKeyBase64: conv.peer.identityPublicKey,
    conversationId: conv.id,
    senderId: user.id,
    clientMsgId,
    payload,
  });
}

export async function decryptForConversation(params: {
  user: AuthSessionUser;
  privateKeys: DecryptedPrivateKeys;
  conv: ConversationSummary;
  convKey: CryptoKey;
  record: EncryptedMessageRecord;
}): Promise<{ payload: DecryptedMessagePayload; signatureValid: boolean }> {
  return withRatchetSessionLock(params.user.id, params.conv.id, () =>
    decryptForConversationUnlocked(params)
  );
}

async function decryptForConversationUnlocked(params: {
  user: AuthSessionUser;
  privateKeys: DecryptedPrivateKeys;
  conv: ConversationSummary;
  convKey: CryptoKey;
  record: EncryptedMessageRecord;
}): Promise<{ payload: DecryptedMessagePayload; signatureValid: boolean }> {
  const { user, privateKeys, conv, convKey, record } = params;

  const isOwn = record.senderId === user.id;
  if (conv.isGroup) {
    const senderMember = conv.members?.find((m) => m.id === record.senderId);
    const senderSigningPub = isOwn
      ? user.signingPublicKey
      : senderMember?.signingPublicKey ?? conv.peer.signingPublicKey;
    if (!senderSigningPub) {
      throw new Error('Missing group member signing key');
    }
    return decryptMessageEnvelope({
      conversationKey: convKey,
      senderSigningPublicKeyBase64: senderSigningPub,
      record,
    });
  }

  const senderSigningPub = isOwn ? user.signingPublicKey : conv.peer.signingPublicKey;
  const senderIdPub = isOwn ? user.identityPublicKey : conv.peer.identityPublicKey;

  if (!record.ciphertext.startsWith('v3:')) {
    return decryptMessageEnvelope({
      conversationKey: convKey,
      senderSigningPublicKeyBase64: senderSigningPub,
      myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
      senderIdentityPublicKeyBase64: senderIdPub,
      record,
    });
  }

  const expectedAad = `${record.conversationId}:${record.senderId}:${record.clientMsgId}`;
  if (record.aad !== expectedAad) {
    throw new Error('AAD binding mismatch — possible ciphertext relocation');
  }

  const signedContent = new TextEncoder().encode(`${record.aad}|${record.iv}|${record.ciphertext}`);
  const signatureValid = ed25519.verify(
    fromBase64(record.signature),
    signedContent,
    fromBase64(senderSigningPub)
  );
  if (!signatureValid) {
    throw new Error('Ed25519 message signature verification failed');
  }

  const cacheKey = msgCacheKey(record.clientMsgId, record.iv);
  const cachedByIv = await getCachedDecryptedMessage(user.id, conv.id, cacheKey);
  if (cachedByIv) {
    return { payload: cachedByIv, signatureValid };
  }
  if (!record.isEdited) {
    const legacyCached = await getCachedDecryptedMessage(user.id, conv.id, record.clientMsgId);
    if (legacyCached) {
      return { payload: legacyCached, signatureValid };
    }
  }

  if (isOwn) {
    return {
      payload: {
        kind: 'text',
        text: '🔒 Sent from another session',
        sentAt: new Date(record.createdAt).getTime(),
      },
      signatureValid,
    };
  }

  const lockKey = `${user.id}:${conv.id}`;
  const msgTs = new Date(record.createdAt).getTime() || 0;

  const { header } = parseRatchetHeader(record.ciphertext);
  const session = await getRatchetSession(user.id, conv.id);

  const tryDecryptWithResponderX3dh = async () => {
    if (!header.x3dh) return null;
    const localPrekeys = await getLocalPrekeys(user.id);
    if (!localPrekeys || localPrekeys.signedPrekey.keyId !== header.x3dh.spkId) {
      return { mismatch: true as const };
    }

    const opkPriv = header.x3dh.opkId
      ? await peekLocalOneTimePrekey(user.id, header.x3dh.opkId)
      : null;
    if (header.x3dh.opkId && !opkPriv) {
      return { mismatch: true as const };
    }

    const responderState = await initResponderRatchetSession({
      myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
      mySignedPrekeyPrivateKeyBase64: localPrekeys.signedPrekey.privateKey,
      mySignedPrekeyPublicKeyBase64: localPrekeys.signedPrekey.publicKey,
      myOneTimePrekeyPrivateKeyBase64: opkPriv,
      peerIdentityPublicKeyBase64: conv.peer.identityPublicKey,
      x3dh: header.x3dh,
    });

    const { plaintextBytes, nextState } = await ratchetDecrypt({
      state: responderState,
      ciphertext: record.ciphertext,
      iv: record.iv,
      aad: record.aad,
    });

    await saveRatchetSession(user.id, conv.id, nextState);
    if (header.x3dh.opkId && opkPriv) {
      await consumeLocalOneTimePrekey(user.id, header.x3dh.opkId);
    }
    return { mismatch: false as const, plaintextBytes };
  };

  const finishSuccess = async (plaintextBytes: Uint8Array) => {
    const payload = JSON.parse(new TextDecoder().decode(plaintextBytes)) as DecryptedMessagePayload;
    await cacheDecryptedMessage(user.id, conv.id, cacheKey, payload);
    const prevGood = lastGoodDecryptedTs.get(lockKey) ?? 0;
    if (msgTs >= prevGood) {
      lastGoodDecryptedTs.set(lockKey, msgTs);
      needsSessionReset.delete(lockKey);
    }
    return { payload, signatureValid };
  };

  if (!session || (header.x3dh && !session.DHr && session.Nr === 0)) {
    if (!header.x3dh) {
      if (msgTs >= (lastGoodDecryptedTs.get(lockKey) ?? 0)) {
        needsSessionReset.add(lockKey);
      }
      return {
        payload: {
          kind: 'text',
          text: '🔒 Encrypted on another session',
          sentAt: msgTs || Date.now(),
        },
        signatureValid,
      };
    }

    const initRes = await tryDecryptWithResponderX3dh();
    if (!initRes || initRes.mismatch) {
      if (msgTs >= (lastGoodDecryptedTs.get(lockKey) ?? 0)) {
        needsSessionReset.add(lockKey);
      }
      return {
        payload: {
          kind: 'text',
          text: '🔒 Encrypted on another session',
          sentAt: msgTs || Date.now(),
        },
        signatureValid,
      };
    }
    return finishSuccess(initRes.plaintextBytes);
  }

  try {
    const { plaintextBytes, nextState } = await ratchetDecrypt({
      state: session,
      ciphertext: record.ciphertext,
      iv: record.iv,
      aad: record.aad,
    });
    await saveRatchetSession(user.id, conv.id, nextState);
    return finishSuccess(plaintextBytes);
  } catch (err) {
    // Peer initiated simultaneously or reset their device session with a fresh X3DH header
    if (header.x3dh && session.initEkPub !== header.x3dh.ekPub) {
      try {
        const recovered = await tryDecryptWithResponderX3dh();
        if (recovered && !recovered.mismatch) {
          return finishSuccess(recovered.plaintextBytes);
        }
        if (recovered?.mismatch) {
          if (msgTs >= (lastGoodDecryptedTs.get(lockKey) ?? 0)) {
            needsSessionReset.add(lockKey);
          }
          return {
            payload: {
              kind: 'text',
              text: '🔒 Encrypted on another session',
              sentAt: msgTs || Date.now(),
            },
            signatureValid,
          };
        }
      } catch {
        // Fall through to failure handling below
      }
    }

    if (msgTs >= (lastGoodDecryptedTs.get(lockKey) ?? 0)) {
      needsSessionReset.add(lockKey);
    }
    throw err;
  }
}


/**
 * Decrypt a conversation batch under one lock and in message order. Keeping
 * the whole batch atomic prevents another refresh/realtime callback from
 * interleaving ratchet state updates between adjacent messages.
 */
export async function decryptBatchForConversation(params: {
  user: AuthSessionUser;
  privateKeys: DecryptedPrivateKeys;
  conv: ConversationSummary;
  convKey: CryptoKey;
  records: EncryptedMessageRecord[];
}): Promise<PromiseSettledResult<{ payload: DecryptedMessagePayload; signatureValid: boolean }>[]> {
  const { user, conv, records } = params;
  return withRatchetSessionLock(user.id, conv.id, async () => {
    const ordered = records
      .map((record, index) => ({ record, index }))
      .sort((a, b) => {
        const timeDelta = new Date(a.record.createdAt).getTime() - new Date(b.record.createdAt).getTime();
        return timeDelta || a.index - b.index;
      });
    const results: PromiseSettledResult<{ payload: DecryptedMessagePayload; signatureValid: boolean }>[] =
      new Array(records.length);

    for (const { record, index } of ordered) {
      try {
        results[index] = {
          status: 'fulfilled',
          value: await decryptForConversationUnlocked({ ...params, record }),
        };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
    return results;
  });
}
