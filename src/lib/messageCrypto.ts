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
  getCachedDecryptedMessage,
  getLocalPrekeys,
  getRatchetSession,
  saveLocalPrekeys,
  saveRatchetSession,
} from './ratchetStore';

let prekeySyncInFlight: Promise<void> | null = null;
const negativePrekeyCache = new Map<string, number>();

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

export async function ensureLocalPrekeysPublished(
  userId: string,
  signingPrivateKeyBase64: string
): Promise<void> {
  if (prekeySyncInFlight) return prekeySyncInFlight;
  prekeySyncInFlight = (async () => {
    try {
      let store = await getLocalPrekeys(userId);
      let needsUpload = false;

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
        };
        await saveLocalPrekeys(userId, store);
        needsUpload = true;
      } else if (Object.keys(store.oneTimePrekeys).length < 4) {
        const opks = generateOneTimePrekeys(8);
        for (const k of opks) store.oneTimePrekeys[k.keyId] = k;
        await saveLocalPrekeys(userId, store);
        needsUpload = true;
      }

      if (needsUpload && store) {
        await apiFetch('/api/keys/prekeys', {
          method: 'POST',
          body: JSON.stringify({
            signedPrekeyId: store.signedPrekey.keyId,
            signedPrekeyPublic: store.signedPrekey.publicKey,
            signedPrekeySignature: store.signedPrekey.signature,
            oneTimePrekeys: Object.values(store.oneTimePrekeys).map((k) => ({
              keyId: k.keyId,
              publicKey: k.publicKey,
            })),
          }),
        });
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
  const aad = `${conv.id}:${user.id}:${clientMsgId}`;
  const plaintextBytes = new TextEncoder().encode(JSON.stringify(payload));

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
    await cacheDecryptedMessage(user.id, conv.id, clientMsgId, payload);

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

  const cached = await getCachedDecryptedMessage(user.id, conv.id, record.clientMsgId);
  if (cached) {
    return { payload: cached, signatureValid };
  }

  if (isOwn) {
    return {
      payload: {
        kind: 'text',
        text: '🔒 Sent from another device session (Forward Secrecy)',
        sentAt: new Date(record.createdAt).getTime(),
      },
      signatureValid,
    };
  }

  const { header } = parseRatchetHeader(record.ciphertext);
  let session = await getRatchetSession(user.id, conv.id);

  if (!session || (header.x3dh && !session.DHr && session.Nr === 0)) {
    if (!header.x3dh) {
      return {
        payload: {
          kind: 'text',
          text: '🔒 Encrypted for an earlier device session (Forward Secrecy)',
          sentAt: new Date(record.createdAt).getTime(),
        },
        signatureValid,
      };
    }
    const localPrekeys = await getLocalPrekeys(user.id);
    if (!localPrekeys || localPrekeys.signedPrekey.keyId !== header.x3dh.spkId) {
      return {
        payload: {
          kind: 'text',
          text: '🔒 Encrypted for another device session (Forward Secrecy)',
          sentAt: new Date(record.createdAt).getTime(),
        },
        signatureValid,
      };
    }

    const opkPriv = header.x3dh.opkId
      ? await consumeLocalOneTimePrekey(user.id, header.x3dh.opkId)
      : null;

    session = await initResponderRatchetSession({
      myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
      mySignedPrekeyPrivateKeyBase64: localPrekeys.signedPrekey.privateKey,
      mySignedPrekeyPublicKeyBase64: localPrekeys.signedPrekey.publicKey,
      myOneTimePrekeyPrivateKeyBase64: opkPriv,
      peerIdentityPublicKeyBase64: conv.peer.identityPublicKey,
      x3dh: header.x3dh,
    });
  }

  const { plaintextBytes, nextState } = await ratchetDecrypt({
    state: session,
    ciphertext: record.ciphertext,
    iv: record.iv,
    aad: record.aad,
  });

  await saveRatchetSession(user.id, conv.id, nextState);
  const payload = JSON.parse(new TextDecoder().decode(plaintextBytes)) as DecryptedMessagePayload;
  await cacheDecryptedMessage(user.id, conv.id, record.clientMsgId, payload);
  return { payload, signatureValid };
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
