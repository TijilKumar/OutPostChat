import { describe, expect, it } from 'vitest';
import { generateUserKeyBundle } from './crypto';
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
});
