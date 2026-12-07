import { describe, expect, it } from 'vitest';
import { deriveConversationKey, generateUserKeyBundle } from './crypto';
import { decryptForConversation, encryptForConversation } from './messageCrypto';
import {
  clearRatchetVault,
  saveLocalPrekeys,
  saveRatchetSession,
} from './ratchetStore';
import type { ConversationSummary, EncryptedMessageRecord } from '../types';
import {
  generateOneTimePrekeys,
  generateSignedPrekey,
  initResponderRatchetSession,
  initSenderRatchetSession,
  parseRatchetHeader,
  ratchetDecrypt,
  ratchetEncrypt,
} from './ratchet';

describe('X3DH + Double Ratchet Forward Secrecy (src/lib/ratchet.ts)', () => {
  it('supports bidirectional messaging, out-of-order delivery, and forward secrecy after ratchet step', async () => {
    const alice = await generateUserKeyBundle('AliceStrongPass1!');
    const bob = await generateUserKeyBundle('BobStrongPass2!');

    const bobSpk = generateSignedPrekey(bob.privateKeys.signingPrivateKey, 1);
    const bobOpks = generateOneTimePrekeys(2);
    const opk0 = bobOpks[0];

    let aliceState = await initSenderRatchetSession({
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      peerBundle: {
        userId: 'bob-id',
        identityPublicKey: bob.identityPublicKey,
        signingPublicKey: bob.signingPublicKey,
        signedPrekeyId: bobSpk.keyId,
        signedPrekeyPublic: bobSpk.publicKey,
        signedPrekeySignature: bobSpk.signature,
        oneTimePrekey: { keyId: opk0.keyId, publicKey: opk0.publicKey },
      },
    });

    // Alice sends 2 messages before Bob replies (test out-of-order delivery)
    const aad1 = 'conv:alice:m1';
    const aad2 = 'conv:alice:m2';
    const enc1 = await ratchetEncrypt({
      state: aliceState,
      plaintextBytes: new TextEncoder().encode('Message 1'),
      aad: aad1,
    });
    aliceState = enc1.nextState;

    const enc2 = await ratchetEncrypt({
      state: aliceState,
      plaintextBytes: new TextEncoder().encode('Message 2'),
      aad: aad2,
    });
    aliceState = enc2.nextState;

    expect(enc1.ciphertext.startsWith('v3:')).toBe(true);

    // Bob initializes responder session using first arrived packet (enc2 first!)
    const { header: h2 } = parseRatchetHeader(enc2.ciphertext);
    expect(h2.x3dh).toBeDefined();

    let bobState = await initResponderRatchetSession({
      myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
      mySignedPrekeyPrivateKeyBase64: bobSpk.privateKey,
      mySignedPrekeyPublicKeyBase64: bobSpk.publicKey,
      myOneTimePrekeyPrivateKeyBase64: opk0.privateKey,
      peerIdentityPublicKeyBase64: alice.identityPublicKey,
      x3dh: h2.x3dh!,
    });

    const dec2 = await ratchetDecrypt({
      state: bobState,
      ciphertext: enc2.ciphertext,
      iv: enc2.iv,
      aad: aad2,
    });
    bobState = dec2.nextState;
    expect(new TextDecoder().decode(dec2.plaintextBytes)).toBe('Message 2');

    // Out-of-order enc1 still decrypts via skipped message key cache
    const dec1 = await ratchetDecrypt({
      state: bobState,
      ciphertext: enc1.ciphertext,
      iv: enc1.iv,
      aad: aad1,
    });
    bobState = dec1.nextState;
    expect(new TextDecoder().decode(dec1.plaintextBytes)).toBe('Message 1');

    // Bob replies -> triggers DH ratchet rotation on Alice's side
    const aad3 = 'conv:bob:m3';
    const enc3 = await ratchetEncrypt({
      state: bobState,
      plaintextBytes: new TextEncoder().encode('Reply from Bob'),
      aad: aad3,
    });
    bobState = enc3.nextState;

    const dec3 = await ratchetDecrypt({
      state: aliceState,
      ciphertext: enc3.ciphertext,
      iv: enc3.iv,
      aad: aad3,
    });
    aliceState = dec3.nextState;
    expect(new TextDecoder().decode(dec3.plaintextBytes)).toBe('Reply from Bob');

    // Alice replies again -> new DH ratchet key (ephemeral X25519 rotation)
    const aad4 = 'conv:alice:m4';
    const enc4 = await ratchetEncrypt({
      state: aliceState,
      plaintextBytes: new TextEncoder().encode('After DH rotation'),
      aad: aad4,
    });
    aliceState = enc4.nextState;
    const { header: h4 } = parseRatchetHeader(enc4.ciphertext);
    expect(h4.dhPub).not.toBe(h2.dhPub);

    const dec4 = await ratchetDecrypt({
      state: bobState,
      ciphertext: enc4.ciphertext,
      iv: enc4.iv,
      aad: aad4,
    });
    expect(new TextDecoder().decode(dec4.plaintextBytes)).toBe('After DH rotation');

    // Forward Secrecy Verification:
    // Even if an attacker compromises BOTH Alice's and Bob's long-term identity keys + SPK later,
    // without the deleted one-time prekey `opk0.privateKey` (or rotated ratchet chain state),
    // the recorded past ciphertext `enc1` CANNOT be decrypted.
    const compromisedSessionWithoutDeletedOpk = await initResponderRatchetSession({
      myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
      mySignedPrekeyPrivateKeyBase64: bobSpk.privateKey,
      mySignedPrekeyPublicKeyBase64: bobSpk.publicKey,
      myOneTimePrekeyPrivateKeyBase64: null, // deleted after initial X3DH!
      peerIdentityPublicKeyBase64: alice.identityPublicKey,
      x3dh: h2.x3dh!,
    });

    await expect(
      ratchetDecrypt({
        state: compromisedSessionWithoutDeletedOpk,
        ciphertext: enc1.ciphertext,
        iv: enc1.iv,
        aad: aad1,
      })
    ).rejects.toThrow();
  });

  it('handles concurrent burst decryption and recovers from simultaneous X3DH initiation', async () => {
    const alice = await generateUserKeyBundle('AliceStrongPass1!');
    const bob = await generateUserKeyBundle('BobStrongPass2!');
    const aliceId = '11111111-1111-4111-8111-111111111111';
    const bobId = '22222222-2222-4222-8222-222222222222';
    const convId = '33333333-3333-4333-8333-333333333333';

    await clearRatchetVault(aliceId);
    await clearRatchetVault(bobId);

    const aliceSpk = generateSignedPrekey(alice.privateKeys.signingPrivateKey, 10);
    const aliceOpks = generateOneTimePrekeys(4);
    const aliceOpkMap: Record<string, { keyId: string; publicKey: string; privateKey: string }> = {};
    for (const k of aliceOpks) aliceOpkMap[k.keyId] = k;
    await saveLocalPrekeys(aliceId, {
      signedPrekey: aliceSpk,
      oneTimePrekeys: aliceOpkMap,
      synced: true,
    });

    const bobSpk = generateSignedPrekey(bob.privateKeys.signingPrivateKey, 20);
    const bobOpks = generateOneTimePrekeys(4);
    const bobOpkMap: Record<string, { keyId: string; publicKey: string; privateKey: string }> = {};
    for (const k of bobOpks) bobOpkMap[k.keyId] = k;
    await saveLocalPrekeys(bobId, {
      signedPrekey: bobSpk,
      oneTimePrekeys: bobOpkMap,
      synced: true,
    });

    // Both Alice and Bob pre-create initiator sessions (simultaneous init collision!)
    const aliceInit = await initSenderRatchetSession({
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      peerBundle: {
        userId: bobId,
        identityPublicKey: bob.identityPublicKey,
        signingPublicKey: bob.signingPublicKey,
        signedPrekeyId: bobSpk.keyId,
        signedPrekeyPublic: bobSpk.publicKey,
        signedPrekeySignature: bobSpk.signature,
        oneTimePrekey: { keyId: bobOpks[0].keyId, publicKey: bobOpks[0].publicKey },
      },
    });
    await saveRatchetSession(aliceId, convId, aliceInit);

    const bobWrongInit = await initSenderRatchetSession({
      myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
      peerBundle: {
        userId: aliceId,
        identityPublicKey: alice.identityPublicKey,
        signingPublicKey: alice.signingPublicKey,
        signedPrekeyId: aliceSpk.keyId,
        signedPrekeyPublic: aliceSpk.publicKey,
        signedPrekeySignature: aliceSpk.signature,
        oneTimePrekey: { keyId: aliceOpks[0].keyId, publicKey: aliceOpks[0].publicKey },
      },
    });
    await saveRatchetSession(bobId, convId, bobWrongInit);

    const aliceUser = {
      id: aliceId,
      username: 'alice',
      displayName: 'Alice',
      bio: '',
      avatarUrl: null,
      role: 'USER' as const,
      identityPublicKey: alice.identityPublicKey,
      signingPublicKey: alice.signingPublicKey,
      encryptedPrivateKeys: '',
      keySalt: '',
      storageBytesUsed: 0,
      lastSeenAt: new Date().toISOString(),
    };
    const bobUser = {
      id: bobId,
      username: 'bob',
      displayName: 'Bob',
      bio: '',
      avatarUrl: null,
      role: 'USER' as const,
      identityPublicKey: bob.identityPublicKey,
      signingPublicKey: bob.signingPublicKey,
      encryptedPrivateKeys: '',
      keySalt: '',
      storageBytesUsed: 0,
      lastSeenAt: new Date().toISOString(),
    };

    const convForAlice: ConversationSummary = {
      id: convId,
      peer: bobUser,
      disappearingSeconds: 0,
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    };
    const convForBob: ConversationSummary = {
      id: convId,
      peer: aliceUser,
      disappearingSeconds: 0,
      lastMessageAt: new Date().toISOString(),
      unreadCount: 0,
    };

    const convKeyAlice = await deriveConversationKey(
      alice.privateKeys.identityPrivateKey,
      bob.identityPublicKey,
      aliceId,
      bobId
    );
    const convKeyBob = await deriveConversationKey(
      bob.privateKeys.identityPrivateKey,
      alice.identityPublicKey,
      bobId,
      aliceId
    );

    // Alice sends 4 consecutive messages before Bob reads any
    const records: EncryptedMessageRecord[] = [];
    for (let i = 0; i < 4; i++) {
      const clientMsgId = `msg-${i}`;
      const env = await encryptForConversation({
        user: aliceUser,
        privateKeys: alice.privateKeys,
        conv: convForAlice,
        convKey: convKeyAlice,
        clientMsgId,
        payload: { kind: 'text', text: `Burst ${i}`, sentAt: Date.now() + i },
      });
      records.push({
        id: `id-${i}`,
        conversationId: convId,
        senderId: aliceId,
        clientMsgId,
        ciphertext: env.ciphertext,
        iv: env.iv,
        aad: env.aad,
        signature: env.signature,
        isEdited: false,
        status: 'sent',
        reactions: {},
        createdAt: new Date(Date.now() + i).toISOString(),
      });
    }

    // Even if Bob decrypts all 4 via concurrent Promise.all despite having a colliding initiator session,
    // per-conversation lock + responder fallback must decrypt every single message cleanly.
    const decryptedBurst = await Promise.all(
      records.map((record) =>
        decryptForConversation({
          user: bobUser,
          privateKeys: bob.privateKeys,
          conv: convForBob,
          convKey: convKeyBob,
          record,
        })
      )
    );
    expect(decryptedBurst.map((d) => d.payload.text)).toEqual([
      'Burst 0',
      'Burst 1',
      'Burst 2',
      'Burst 3',
    ]);

    // Now Bob replies on the recovered session and Alice must decrypt cleanly
    const bobReplyEnv = await encryptForConversation({
      user: bobUser,
      privateKeys: bob.privateKeys,
      conv: convForBob,
      convKey: convKeyBob,
      clientMsgId: 'bob-reply-1',
      payload: { kind: 'text', text: 'Recovered reply', sentAt: Date.now() + 10 },
    });
    const decReply = await decryptForConversation({
      user: aliceUser,
      privateKeys: alice.privateKeys,
      conv: convForAlice,
      convKey: convKeyAlice,
      record: {
        id: 'bob-id-1',
        conversationId: convId,
        senderId: bobId,
        clientMsgId: 'bob-reply-1',
        ciphertext: bobReplyEnv.ciphertext,
        iv: bobReplyEnv.iv,
        aad: bobReplyEnv.aad,
        signature: bobReplyEnv.signature,
        isEdited: false,
        status: 'sent',
        reactions: {},
        createdAt: new Date(Date.now() + 10).toISOString(),
      },
    });
    expect(decReply.payload.text).toBe('Recovered reply');
  });
});
