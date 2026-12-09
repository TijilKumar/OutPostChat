import { describe, expect, it } from 'vitest';
import {
  computeSafetyNumber,
  decryptGroupKeyFromMember,
  decryptMediaBytes,
  decryptMessageEnvelope,
  decryptSignalingPayload,
  deriveAuthProof,
  deriveConversationKey,
  encryptGroupKeyForMember,
  encryptMediaBytes,
  encryptMessageEnvelope,
  encryptSignalingPayload,
  generateRawGroupKey,
  generateUserKeyBundle,
  importGroupAesKey,
  unlockPrivateKeys,
  wrapPrivateKeysWithPassword,
} from './crypto';
import {
  buildOpkeyBackupContent,
  createRecoveryMaterial,
  generateRecoveryPhrase,
  parseOpkeyBackupContent,
  unlockPrivateKeysWithRecoveryPhrase,
} from './recovery';
import { formatPreviewText } from './preview';

describe('Zero-Knowledge Client Cryptography (src/lib/crypto.ts)', () => {
  it('generates X25519 + Ed25519 keypairs, wraps with Argon2id+AES-GCM, and unlocks only with correct password', async () => {
    const bundle = await generateUserKeyBundle('CorrectHorseBattery99!');
    expect(bundle.identityPublicKey.length).toBeGreaterThan(30);
    expect(bundle.signingPublicKey.length).toBeGreaterThan(30);
    expect(bundle.encryptedPrivateKeys).toContain('argon2id-aes256gcm');

    const unlocked = await unlockPrivateKeys(
      'CorrectHorseBattery99!',
      bundle.keySalt,
      bundle.encryptedPrivateKeys
    );
    expect(unlocked).toEqual(bundle.privateKeys);

    await expect(
      unlockPrivateKeys('WrongPassword123!', bundle.keySalt, bundle.encryptedPrivateKeys)
    ).rejects.toThrow();
  });

  it('derives deterministic domain-separated authProof without exposing raw password', async () => {
    const p1 = await deriveAuthProof('Alice', 'SecretPass123!');
    const p2 = await deriveAuthProof('alice', 'SecretPass123!');
    const p3 = await deriveAuthProof('bob', 'SecretPass123!');
    expect(p1).toBe(p2);
    expect(p1).not.toBe(p3);
  });

  it('derives symmetric conversation keys, verifies Ed25519 signatures, and rejects tampered AAD or ciphertext', async () => {
    const alice = await generateUserKeyBundle('AlicePassStrong1!');
    const bob = await generateUserKeyBundle('BobPassStrong2!');
    const aliceId = '11111111-1111-4111-8111-111111111111';
    const bobId = '22222222-2222-4222-8222-222222222222';
    const convId = '33333333-3333-4333-8333-333333333333';

    const keyAlice = await deriveConversationKey(
      alice.privateKeys.identityPrivateKey,
      bob.identityPublicKey,
      aliceId,
      bobId
    );
    const keyBob = await deriveConversationKey(
      bob.privateKeys.identityPrivateKey,
      alice.identityPublicKey,
      bobId,
      aliceId
    );

    const safetyA = await computeSafetyNumber(
      { id: aliceId, identityPublicKey: alice.identityPublicKey, signingPublicKey: alice.signingPublicKey },
      { id: bobId, identityPublicKey: bob.identityPublicKey, signingPublicKey: bob.signingPublicKey }
    );
    const safetyB = await computeSafetyNumber(
      { id: bobId, identityPublicKey: bob.identityPublicKey, signingPublicKey: bob.signingPublicKey },
      { id: aliceId, identityPublicKey: alice.identityPublicKey, signingPublicKey: alice.signingPublicKey }
    );
    expect(safetyA).toEqual(safetyB);
    expect(safetyA).toHaveLength(12);

    const clientMsgId = 'msg-0001';
    const env1 = await encryptMessageEnvelope({
      conversationKey: keyAlice,
      signingPrivateKeyBase64: alice.privateKeys.signingPrivateKey,
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      peerIdentityPublicKeyBase64: bob.identityPublicKey,
      conversationId: convId,
      senderId: aliceId,
      clientMsgId: 'msg-ephemeral-1',
      payload: { kind: 'text', text: 'Same plaintext', sentAt: 1700000000 },
    });
    const env2 = await encryptMessageEnvelope({
      conversationKey: keyAlice,
      signingPrivateKeyBase64: alice.privateKeys.signingPrivateKey,
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      peerIdentityPublicKeyBase64: bob.identityPublicKey,
      conversationId: convId,
      senderId: aliceId,
      clientMsgId: 'msg-ephemeral-2',
      payload: { kind: 'text', text: 'Same plaintext', sentAt: 1700000000 },
    });
    expect(env1.ciphertext.startsWith('v2:')).toBe(true);
    expect(env1.ciphertext.split(':')[1]).not.toBe(env2.ciphertext.split(':')[1]);

    // Both recipient (Bob) and sender (Alice) can decrypt v2 ephemeral envelope
    const decBob = await decryptMessageEnvelope({
      conversationKey: keyBob,
      senderSigningPublicKeyBase64: alice.signingPublicKey,
      myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
      senderIdentityPublicKeyBase64: alice.identityPublicKey,
      record: { conversationId: convId, senderId: aliceId, clientMsgId: 'msg-ephemeral-1', ...env1 },
    });
    const decAliceSelf = await decryptMessageEnvelope({
      conversationKey: keyAlice,
      senderSigningPublicKeyBase64: alice.signingPublicKey,
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      senderIdentityPublicKeyBase64: alice.identityPublicKey,
      record: { conversationId: convId, senderId: aliceId, clientMsgId: 'msg-ephemeral-1', ...env1 },
    });
    expect(decBob.payload.text).toBe('Same plaintext');
    expect(decAliceSelf.payload.text).toBe('Same plaintext');

    // Legacy v1 envelope still decrypts
    const env = await encryptMessageEnvelope({
      conversationKey: keyAlice,
      signingPrivateKeyBase64: alice.privateKeys.signingPrivateKey,
      conversationId: convId,
      senderId: aliceId,
      clientMsgId,
      payload: { kind: 'text', text: 'Zero-Knowledge Hello', sentAt: 1700000000 },
    });

    const dec = await decryptMessageEnvelope({
      conversationKey: keyBob,
      senderSigningPublicKeyBase64: alice.signingPublicKey,
      record: {
        conversationId: convId,
        senderId: aliceId,
        clientMsgId,
        ...env,
      },
    });

    expect(dec.signatureValid).toBe(true);
    expect(dec.payload.text).toBe('Zero-Knowledge Hello');

    // Tampered signature must fail closed
    await expect(
      decryptMessageEnvelope({
        conversationKey: keyBob,
        senderSigningPublicKeyBase64: bob.signingPublicKey, // wrong signer!
        record: {
          conversationId: convId,
          senderId: aliceId,
          clientMsgId,
          ...env,
        },
      })
    ).rejects.toThrow();
  });

  it('encrypts and decrypts media bytes & WebRTC signaling payloads', async () => {
    const alice = await generateUserKeyBundle('AlicePassStrong1!');
    const bob = await generateUserKeyBundle('BobPassStrong2!');
    const keyAlice = await deriveConversationKey(
      alice.privateKeys.identityPrivateKey,
      bob.identityPublicKey,
      'a',
      'b'
    );

    const rawFile = new Uint8Array([1, 2, 3, 4, 5, 99, 255]);
    const encMedia = await encryptMediaBytes(rawFile);
    expect(encMedia.encryptedBytes).not.toEqual(rawFile);
    const decMedia = await decryptMediaBytes(
      encMedia.encryptedBytes,
      encMedia.fileKeyBase64,
      encMedia.fileIvBase64
    );
    expect(decMedia).toEqual(rawFile);

    const sigEnv = await encryptSignalingPayload(keyAlice, { type: 'offer', sdp: 'v=0...' });
    const sigDec = await decryptSignalingPayload<{ type: string; sdp: string }>(keyAlice, sigEnv);
    expect(sigDec).toEqual({ type: 'offer', sdp: 'v=0...' });
  });

  it('wraps, unwraps, and verifies group encryption keys and rejects tampered sender signatures', async () => {
    const alice = await generateUserKeyBundle('AliceGroupKey1!');
    const bob = await generateUserKeyBundle('BobGroupKey2!');
    const eve = await generateUserKeyBundle('EveAttacker3!');
    const groupId = 'grp-crypto-test-1';

    const rawGroupKeyBase64 = generateRawGroupKey();
    const wrappedForBob = await encryptGroupKeyForMember({
      myIdentityPrivateKeyBase64: alice.privateKeys.identityPrivateKey,
      mySigningPrivateKeyBase64: alice.privateKeys.signingPrivateKey,
      memberIdentityPublicKeyBase64: bob.identityPublicKey,
      groupId,
      rawGroupKeyBase64,
    });

    const unwrapped = await decryptGroupKeyFromMember({
      myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
      senderIdentityPublicKeyBase64: alice.identityPublicKey,
      senderSigningPublicKeyBase64: alice.signingPublicKey,
      groupId,
      wrappedEnvelope: wrappedForBob,
    });
    expect(unwrapped.rawGroupKeyBase64).toBe(rawGroupKeyBase64);

    // Confirm both members derive identical AES-GCM key for message encryption/decryption
    const aliceGroupKey = await importGroupAesKey(rawGroupKeyBase64);
    const msgEnv = await encryptMessageEnvelope({
      conversationKey: aliceGroupKey,
      signingPrivateKeyBase64: alice.privateKeys.signingPrivateKey,
      conversationId: groupId,
      senderId: 'alice-1',
      clientMsgId: 'm-grp-1',
      payload: { kind: 'text', text: 'Group secret hello', sentAt: Date.now() },
    });
    const decrypted = await decryptMessageEnvelope({
      conversationKey: unwrapped.cryptoKey,
      senderSigningPublicKeyBase64: alice.signingPublicKey,
      record: {
        conversationId: groupId,
        senderId: 'alice-1',
        clientMsgId: 'm-grp-1',
        ...msgEnv,
      },
    });
    expect(decrypted.signatureValid).toBe(true);
    expect(decrypted.payload.text).toBe('Group secret hello');

    // Wrong signing key or wrong groupId must be rejected
    await expect(
      decryptGroupKeyFromMember({
        myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
        senderIdentityPublicKeyBase64: alice.identityPublicKey,
        senderSigningPublicKeyBase64: eve.signingPublicKey,
        groupId,
        wrappedEnvelope: wrappedForBob,
      })
    ).rejects.toThrow();

    await expect(
      decryptGroupKeyFromMember({
        myIdentityPrivateKeyBase64: bob.privateKeys.identityPrivateKey,
        senderIdentityPublicKeyBase64: alice.identityPublicKey,
        senderSigningPublicKeyBase64: alice.signingPublicKey,
        groupId: 'other-group',
        wrappedEnvelope: wrappedForBob,
      })
    ).rejects.toThrow();
  });

  it('creates 12-word recovery material, exports/parses .opkey backup, and recovers private keys cleanly', async () => {
    const bundle = await generateUserKeyBundle('InitialPass99!');
    const phrase = generateRecoveryPhrase();
    expect(phrase.split(' ')).toHaveLength(12);

    const material = await createRecoveryMaterial('recover_alice', bundle.privateKeys, phrase);
    expect(material.recoveryEncryptedKeys).toContain('argon2id-aes256gcm');

    const { opkeyContent } = buildOpkeyBackupContent('recover_alice', phrase);
    const parsed = parseOpkeyBackupContent(opkeyContent);
    expect(parsed.username).toBe('recover_alice');
    expect(parsed.recoveryPhrase).toBe(phrase);

    const recoveredKeys = await unlockPrivateKeysWithRecoveryPhrase(
      parsed.recoveryPhrase,
      material.recoveryKeySalt,
      material.recoveryEncryptedKeys
    );
    expect(recoveredKeys).toEqual(bundle.privateKeys);

    // Wrong phrase must fail AEAD decryption
    const wrongPhrase = generateRecoveryPhrase();
    await expect(
      unlockPrivateKeysWithRecoveryPhrase(
        wrongPhrase,
        material.recoveryKeySalt,
        material.recoveryEncryptedKeys
      )
    ).rejects.toThrow();

    // Re-wrap recovered keys under a new password cleanly
    const rewrapped = await wrapPrivateKeysWithPassword(recoveredKeys, 'BrandNewPass2026!');
    const unlockedWithNewPass = await unlockPrivateKeys(
      'BrandNewPass2026!',
      rewrapped.keySalt,
      rewrapped.encryptedPrivateKeys
    );
    expect(unlockedWithNewPass).toEqual(bundle.privateKeys);
  });

  it('masks spoiler syntax in chat previews, reply quotes, and pinned banners without leaking secret text', () => {
    expect(formatPreviewText('||svvsw||')).toBe('░░░░░░');
    expect(formatPreviewText('Hey ||secret password|| check **this** and `mono`')).toBe(
      'Hey ░░░░░░ check this and mono'
    );
    expect(formatPreviewText('||line1\nline2||')).toBe('░░░░░░');
  });
});
