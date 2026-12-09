import type { VercelRequest, VercelResponse } from '@vercel/node';
import { beforeEach, describe, expect, it } from 'vitest';
import { APP_CLIENT_HEADER_VALUE, hashPasswordArgon2id, verifyPasswordArgon2id } from '../_lib/security.js';
import { INACTIVE_ACCOUNT_MS, MAX_RETENTION_MS, purgeExpiredData } from '../_lib/retention.js';
import { getSandboxDb } from '../_lib/supabase.js';
import apiRouter from '../index.js';
import groupsJoinHandler from '../_handlers/groups/join.js';
import usersBlockHandler from '../_handlers/users/block.js';
import adminTelemetryHandler from '../_handlers/admin/telemetry.js';
import adminActionHandler from '../_handlers/admin/action.js';
import authRecoveryHandler from '../_handlers/auth/recovery.js';
import botAnnouncementsHandler from '../_handlers/bot/announcements.js';
import signupHandler from '../_handlers/auth/signup.js';
import loginInitHandler from '../_handlers/auth/login-init.js';
import loginHandler from '../_handlers/auth/login.js';
import challengeHandler from '../_handlers/auth/challenge.js';
import prekeysHandler from '../_handlers/keys/prekeys.js';
import {
  createRecoveryMaterial,
  deriveRecoveryKdfSecret,
  generateRecoveryPhrase,
} from '../../src/lib/recovery.js';
import {
  createSrpEnrollment,
  finishClientSrpLogin,
  startClientSrpLogin,
} from '../../src/lib/srp.js';
import conversationsHandler from '../_handlers/conversations/index.js';
import groupsHandler from '../_handlers/groups/index.js';
import groupByIdHandler from '../_handlers/groups/[id].js';
import callSignalHandler from '../_handlers/calls/signal.js';
import messagesHandler from '../_handlers/messages/index.js';
import messageByIdHandler from '../_handlers/messages/[id].js';
import profileUpdateHandler from '../_handlers/profile/update.js';
import pushSubscribeHandler from '../_handlers/push/subscribe.js';
import pushVapidHandler from '../_handlers/push/vapid-key.js';
import tenorAssetHandler from '../_handlers/media/tenor-asset.js';
import tenorSearchHandler from '../_handlers/media/tenor.js';
import uploadUrlHandler from '../_handlers/media/upload-url.js';
import sandboxBlobHandler from '../_handlers/media/sandbox-blob.js';

function createMockReqRes(opts: {
  method: string;
  url?: string;
  body?: unknown;
  query?: Record<string, string>;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
  rawMode?: boolean;
  omitCsrf?: boolean;
}) {
  let statusCode = 200;
  let jsonBody: unknown = null;
  const outHeaders: Record<string, string | string[]> = {};

  const defaultHeaders: Record<string, string> = opts.rawMode
    ? { host: 'localhost:5173' }
    : {
        host: 'localhost:5173',
        origin: 'http://localhost:5173',
        'x-outpost-client': APP_CLIENT_HEADER_VALUE,
        ...(opts.method === 'GET' && opts.cookies?.outpost_csrf && !opts.omitCsrf
          ? { 'x-outpost-csrf': opts.cookies.outpost_csrf }
          : {}),
      };

  const req = {
    method: opts.method,
    url: opts.url,
    body: opts.body,
    query: opts.query ?? {},
    cookies: opts.cookies ?? {},
    headers: {
      ...defaultHeaders,
      ...opts.headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as VercelRequest;

  const res = {
    setHeader(k: string, v: string | string[]) {
      outHeaders[k.toLowerCase()] = v;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(data: unknown) {
      jsonBody = data;
      return res;
    },
    send(data: unknown) {
      jsonBody = data;
      return res;
    },
  } as unknown as VercelResponse;

  return {
    req,
    res,
    getResult: () => ({ statusCode, jsonBody, outHeaders }),
  };
}

function extractCookies(headers: Record<string, string | string[]>): Record<string, string> {
  const setCookie = headers['set-cookie'];
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookies: Record<string, string> = {};
  for (const item of list) {
    const pair = item.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) {
      cookies[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim());
    }
  }
  return cookies;
}

async function runSrpHandshake(username: string, password: string) {
  const chalReq = createMockReqRes({
    method: 'GET',
    query: { username },
  });
  await challengeHandler(chalReq.req, chalReq.res);
  expect(chalReq.getResult().statusCode).toBe(200);
  const { challengeToken } = chalReq.getResult().jsonBody as { challengeToken: string };

  const { a, AHex } = await startClientSrpLogin();
  const initReq = createMockReqRes({
    method: 'POST',
    body: { username, A: AHex, challengeToken },
  });
  await loginInitHandler(initReq.req, initReq.res);
  expect(initReq.getResult().statusCode).toBe(200);
  const { srpSalt, B, srpSessionToken } = initReq.getResult().jsonBody as {
    srpSalt: string;
    B: string;
    srpSessionToken: string;
  };

  const { M1Hex, expectedM2Hex } = await finishClientSrpLogin({
    username,
    password,
    srpSaltHex: srpSalt,
    a,
    AHex,
    BHex: B,
  });

  return { A: AHex, M1: M1Hex, expectedM2: expectedM2Hex, srpSessionToken, challengeToken };
}

const SAMPLE_SRP = {
  srpSalt: 'a'.repeat(32),
  srpVerifier: 'b'.repeat(768),
};

describe('API Hardening, Zero-IDOR, Immutable Username & Blaze 404 Guard', () => {
  beforeEach(() => {
    const db = getSandboxDb();
    db.users = [];
    db.sessions = [];
    db.user_devices = [];
    db.signup_cooldowns = [];
    db.conversations = [];
    db.messages = [];
    db.banned_identifiers = [];
    db.admin_audit_logs = [];
    db.user_prekeys = [];
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'BlazeSuperStrongPassword99!';
  });

  it('hashes and verifies authProofs using Argon2id', async () => {
    const hash = await hashPasswordArgon2id('proof-12345678901234567890123456789012');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPasswordArgon2id('proof-12345678901234567890123456789012', hash)).toBe(true);
    expect(await verifyPasswordArgon2id('wrong-12345678901234567890123456789012', hash)).toBe(false);
  });

  it('blocks signup as reserved username `blaze`, enforces immutable username, and returns 404 on /api/admin/* for non-blaze', async () => {
    // Attempt signup as blaze -> 403
    const blazeAttempt = createMockReqRes({
      method: 'POST',
      body: {
        username: 'blaze',
        displayName: 'Imposter',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(blazeAttempt.req, blazeAttempt.res);
    expect(blazeAttempt.getResult().statusCode).toBe(403);

    // Signup alice
    const aliceSignup = createMockReqRes({
      method: 'POST',
      body: {
        username: 'alice_01',
        displayName: 'Alice',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(aliceSignup.req, aliceSignup.res);
    expect(aliceSignup.getResult().statusCode).toBe(201);
    const aliceCookies = extractCookies(aliceSignup.getResult().outHeaders);

    // Alice tries to change username or elevate role -> 400 strict Zod rejection
    const hijackAttempt = createMockReqRes({
      method: 'PATCH',
      cookies: aliceCookies,
      headers: { 'x-outpost-csrf': aliceCookies.outpost_csrf },
      body: { username: 'new_name', role: 'SUPER_ADMIN' },
    });
    await profileUpdateHandler(hijackAttempt.req, hijackAttempt.res);
    expect(hijackAttempt.getResult().statusCode).toBe(400);

    // Alice tries to hit /api/admin/telemetry -> strictly 404 Not Found!
    const adminAttempt = createMockReqRes({
      method: 'GET',
      cookies: aliceCookies,
    });
    await adminTelemetryHandler(adminAttempt.req, adminAttempt.res);
    expect(adminAttempt.getResult().statusCode).toBe(404);
  });

  it('prevents IDOR across conversations and allows seeded `blaze` access to admin telemetry', async () => {
    // Signup alice, bob, charlie
    const mkUser = async (username: string) => {
      const r = createMockReqRes({
        method: 'POST',
        body: {
          username,
          displayName: username,
          ...SAMPLE_SRP,
          identityPublicKey: 'b'.repeat(44),
          signingPublicKey: 'c'.repeat(44),
          encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
          keySalt: 'd'.repeat(24),
        },
      });
      await signupHandler(r.req, r.res);
      return {
        cookies: extractCookies(r.getResult().outHeaders),
        userId: (r.getResult().jsonBody as { user: { id: string } }).user.id,
      };
    };

    const alice = await mkUser('alice_op');
    await mkUser('bob_op');
    const charlie = await mkUser('charlie_op');

    // Alice creates conversation with Bob
    const convReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { peerUsername: 'bob_op' },
    });
    await conversationsHandler(convReq.req, convReq.res);
    expect(convReq.getResult().statusCode).toBe(200);
    const convId = (convReq.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    // Charlie attempts IDOR read on Alice<->Bob conversation -> 404
    const idorRead = createMockReqRes({
      method: 'GET',
      cookies: charlie.cookies,
      query: { conversationId: convId },
    });
    await messagesHandler(idorRead.req, idorRead.res);
    expect(idorRead.getResult().statusCode).toBe(404);

    // Seeded `blaze` logs in via SRP-6a PAKE -> 200 on admin telemetry
    const srp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const blazeLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'blaze',
        A: srp.A,
        M1: srp.M1,
        srpSessionToken: srp.srpSessionToken,
      },
    });
    await loginHandler(blazeLogin.req, blazeLogin.res);
    expect(blazeLogin.getResult().statusCode).toBe(200);
    expect((blazeLogin.getResult().jsonBody as { M2: string }).M2).toBe(srp.expectedM2);
    const blazeCookies = extractCookies(blazeLogin.getResult().outHeaders);

    const adminGet = createMockReqRes({
      method: 'GET',
      cookies: blazeCookies,
    });
    await adminTelemetryHandler(adminGet.req, adminGet.res);
    expect(adminGet.getResult().statusCode).toBe(200);
  });

  it('blocks XSS/tracking avatar URLs, cross-origin login, CSRF bypass, reaction injection, and cross-user media path sabotage', async () => {
    // 1. Cross-origin login rejected
    const crossOriginLogin = createMockReqRes({
      method: 'POST',
      headers: { origin: 'https://evil.attacker.test', host: 'localhost:5173' },
      body: { username: 'alice_sec' },
    });
    await loginHandler(crossOriginLogin.req, crossOriginLogin.res);
    expect(crossOriginLogin.getResult().statusCode).toBe(403);

    // Register Alice & Bob
    const mkUser = async (username: string) => {
      const r = createMockReqRes({
        method: 'POST',
        body: {
          username,
          displayName: username,
          ...SAMPLE_SRP,
          identityPublicKey: 'b'.repeat(44),
          signingPublicKey: 'c'.repeat(44),
          encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
          keySalt: 'd'.repeat(24),
        },
      });
      await signupHandler(r.req, r.res);
      return {
        cookies: extractCookies(r.getResult().outHeaders),
        userId: (r.getResult().jsonBody as { user: { id: string } }).user.id,
      };
    };

    const alice = await mkUser('alice_sec');
    const bob = await mkUser('bob_sec');

    // 2. Reject external https:// tracking URL or SVG avatar
    const trackingAvatar = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { avatarUrl: 'https://evil.tracker.example/beacon.png' },
    });
    await profileUpdateHandler(trackingAvatar.req, trackingAvatar.res);
    expect(trackingAvatar.getResult().statusCode).toBe(400);

    const svgAvatar = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { avatarUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
    });
    await profileUpdateHandler(svgAvatar.req, svgAvatar.res);
    expect(svgAvatar.getResult().statusCode).toBe(400);

    // 3. Missing CSRF header rejected as 401 Unauthorized
    const noCsrf = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      body: { peerUsername: 'bob_sec' },
    });
    await conversationsHandler(noCsrf.req, noCsrf.res);
    expect(noCsrf.getResult().statusCode).toBe(401);

    // Create valid conversation
    const convReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { peerUsername: 'bob_sec' },
    });
    await conversationsHandler(convReq.req, convReq.res);
    const convId = (convReq.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    // 4. Bob tries to attach a mediaStoragePath scoped to Alice's userId -> 403
    const aliceBlobPath = `${convId}/${alice.userId}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.enc`;
    const sabotageMsg = createMockReqRes({
      method: 'POST',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: 'msg-sabotage-1',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${convId}:${bob.userId}:msg-sabotage-1`,
        signature: 's'.repeat(64),
        mediaStoragePath: aliceBlobPath,
        mediaSizeBytes: 100,
      },
    });
    await messagesHandler(sabotageMsg.req, sabotageMsg.res);
    expect(sabotageMsg.getResult().statusCode).toBe(403);

    // 5. Alice sends valid message, Bob tries XSS reaction & unauthorized Delete for Everyone
    const aliceMsg = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: 'msg-valid-001',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${convId}:${alice.userId}:msg-valid-001`,
        signature: 's'.repeat(64),
      },
    });
    await messagesHandler(aliceMsg.req, aliceMsg.res);
    expect(aliceMsg.getResult().statusCode).toBe(201);
    const msgId = (aliceMsg.getResult().jsonBody as { message: { id: string } }).message.id;

    const badReact = createMockReqRes({
      method: 'PATCH',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      query: { id: msgId },
      body: { action: 'react', emoji: '<script>alert(1)</script>' },
    });
    await messageByIdHandler(badReact.req, badReact.res);
    expect(badReact.getResult().statusCode).toBe(400);

    const bobDeleteEveryone = createMockReqRes({
      method: 'DELETE',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      query: { id: msgId, mode: 'everyone' },
    });
    await messageByIdHandler(bobDeleteEveryone.req, bobDeleteEveryone.res);
    expect(bobDeleteEveryone.getResult().statusCode).toBe(403);

    // 6. Call signaling relay delivers Alice -> Bob and blocks outsiders (IDOR)
    const charlie = await mkUser('charlie_sig');
    const outsiderSignal = createMockReqRes({
      method: 'POST',
      cookies: charlie.cookies,
      headers: { 'x-outpost-csrf': charlie.cookies.outpost_csrf },
      body: {
        targetUserId: bob.userId,
        conversationId: convId,
        signal: { type: 'call:invite', callId: 'c1', conversationId: convId },
      },
    });
    await callSignalHandler(outsiderSignal.req, outsiderSignal.res);
    expect(outsiderSignal.getResult().statusCode).toBe(404);

    const aliceSignal = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        targetUserId: bob.userId,
        conversationId: convId,
        signal: { type: 'call:invite', callId: 'c1', conversationId: convId },
      },
    });
    await callSignalHandler(aliceSignal.req, aliceSignal.res);
    expect(aliceSignal.getResult().statusCode).toBe(200);

    const bobPoll = createMockReqRes({
      method: 'GET',
      cookies: bob.cookies,
    });
    await callSignalHandler(bobPoll.req, bobPoll.res);
    expect(bobPoll.getResult().statusCode).toBe(200);
    expect((bobPoll.getResult().jsonBody as { signals: Array<{ callId: string }> }).signals).toHaveLength(1);
  });

  it('automatically purges messages, encrypted media blobs, and stale chats older than 36 hours', async () => {
    const db = getSandboxDb();
    const oldTs = new Date(Date.now() - MAX_RETENTION_MS - 60_000).toISOString();
    const freshTs = new Date().toISOString();
    const convOldId = '11111111-1111-4111-8111-111111111111';
    const convFreshId = '22222222-2222-4222-8222-222222222222';
    const blobPath = `${convOldId}/u1/blob.enc`;

    db.blobs.set(blobPath, new Uint8Array([1, 2, 3]));
    db.conversations.push(
      {
        id: convOldId,
        participant_a: 'u1',
        participant_b: 'u2',
        disappearing_seconds: 0,
        last_message_at: oldTs,
        created_at: oldTs,
      },
      {
        id: convFreshId,
        participant_a: 'u1',
        participant_b: 'u3',
        disappearing_seconds: 0,
        last_message_at: freshTs,
        created_at: freshTs,
      }
    );
    db.messages.push(
      {
        id: 'm-old',
        conversation_id: convOldId,
        sender_id: 'u1',
        client_msg_id: 'c-old',
        ciphertext: 'ct',
        iv: 'iv',
        aad: 'aad',
        signature: 'sig',
        media_storage_path: blobPath,
        media_size_bytes: 3,
        is_edited: false,
        edited_at: null,
        status: 'sent',
        reactions: {},
        deleted_for_users: [],
        expires_at: oldTs,
        created_at: oldTs,
      },
      {
        id: 'm-fresh',
        conversation_id: convFreshId,
        sender_id: 'u1',
        client_msg_id: 'c-fresh',
        ciphertext: 'ct',
        iv: 'iv',
        aad: 'aad',
        signature: 'sig',
        media_storage_path: null,
        media_size_bytes: 0,
        is_edited: false,
        edited_at: null,
        status: 'sent',
        reactions: {},
        deleted_for_users: [],
        expires_at: new Date(Date.now() + MAX_RETENTION_MS).toISOString(),
        created_at: freshTs,
      }
    );

    const res = await purgeExpiredData(true);
    expect(res.purgedMessages).toBe(1);
    expect(res.purgedConversations).toBe(1);
    expect(db.blobs.has(blobPath)).toBe(false);
    expect(db.messages.map((m) => m.id)).toEqual(['m-fresh']);
    expect(db.conversations.map((c) => c.id)).toEqual([convFreshId]);
  });

  it('validates VAPID key retrieval and Web Push subscription endpoints', async () => {
    const signup = createMockReqRes({
      method: 'POST',
      body: {
        username: 'push_user',
        displayName: 'Push User',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(signup.req, signup.res);
    const cookies = extractCookies(signup.getResult().outHeaders);

    const vapidReq = createMockReqRes({ method: 'GET', cookies });
    await pushVapidHandler(vapidReq.req, vapidReq.res);
    expect(vapidReq.getResult().statusCode).toBe(200);
    expect((vapidReq.getResult().jsonBody as { enabled: boolean; publicKey: string }).enabled).toBe(true);

    // Reject non-HTTPS push endpoint
    const badSub = createMockReqRes({
      method: 'POST',
      cookies,
      headers: { 'x-outpost-csrf': cookies.outpost_csrf },
      body: {
        endpoint: 'http://insecure.push.test/sub',
        keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(20) },
      },
    });
    await pushSubscribeHandler(badSub.req, badSub.res);
    expect(badSub.getResult().statusCode).toBe(400);

    // Accept valid HTTPS Web Push subscription
    const goodSub = createMockReqRes({
      method: 'POST',
      cookies,
      headers: { 'x-outpost-csrf': cookies.outpost_csrf },
      body: {
        endpoint: 'https://fcm.googleapis.com/fcm/send/example-token-123',
        keys: { p256dh: 'p'.repeat(40), auth: 'a'.repeat(20) },
      },
    });
    await pushSubscribeHandler(goodSub.req, goodSub.res);
    expect(goodSub.getResult().statusCode).toBe(200);
    expect(getSandboxDb().push_subscriptions).toHaveLength(1);

    // Tenor proxy SSRF guard: reject metadata/non-Tenor hosts
    const ssrfMeta = createMockReqRes({
      method: 'GET',
      cookies,
      query: { url: 'http://169.254.169.254/latest/meta-data/' },
    });
    await tenorAssetHandler(ssrfMeta.req, ssrfMeta.res);
    expect(ssrfMeta.getResult().statusCode).toBe(403);

    const ssrfOther = createMockReqRes({
      method: 'GET',
      cookies,
      query: { url: 'https://evil.example.com/pixel.gif' },
    });
    await tenorAssetHandler(ssrfOther.req, ssrfOther.res);
    expect(ssrfOther.getResult().statusCode).toBe(403);

    const badGstaticPath = createMockReqRes({
      method: 'GET',
      cookies,
      query: { url: 'https://fonts.gstatic.com/other/arbitrary.png' },
    });
    await tenorAssetHandler(badGstaticPath.req, badGstaticPath.res);
    expect(badGstaticPath.getResult().statusCode).toBe(403);

    // Zero-key Noto animated items returned cleanly when no API key is configured
    const zeroKeyGifs = createMockReqRes({
      method: 'GET',
      cookies,
      query: { kind: 'gif', q: 'fire' },
    });
    await tenorSearchHandler(zeroKeyGifs.req, zeroKeyGifs.res);
    expect(zeroKeyGifs.getResult().statusCode).toBe(200);
    const gifBody = zeroKeyGifs.getResult().jsonBody as {
      provider: string;
      items: Array<{ previewUrl: string }>;
    };
    expect(gifBody.provider).toBe('noto-animated');
    expect(gifBody.items.length).toBeGreaterThan(0);
    expect(gifBody.items[0].previewUrl.startsWith('/api/media/tenor-asset?url=')).toBe(true);
  });

  it('blocks signup as `outpostchat` bot, delivers `blaze` bot announcements, and blocks non-blaze broadcasts', async () => {
    // 1. Signup as reserved `outpostchat` bot name -> 403
    const botSignup = createMockReqRes({
      method: 'POST',
      body: {
        username: 'outpostchat',
        displayName: 'Fake Bot',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(botSignup.req, botSignup.res);
    expect(botSignup.getResult().statusCode).toBe(403);

    // 2. Normal user cannot call admin announcement action (gets 404)
    const userSignup = createMockReqRes({
      method: 'POST',
      body: {
        username: 'regular_u',
        displayName: 'Regular',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(userSignup.req, userSignup.res);
    const userCookies = extractCookies(userSignup.getResult().outHeaders);

    const nonBlazeBroadcast = createMockReqRes({
      method: 'POST',
      cookies: userCookies,
      headers: { 'x-outpost-csrf': userCookies.outpost_csrf },
      body: {
        action: 'send_bot_announcement',
        text: 'Spoofed alert',
        reauthSrp: { A: 'a'.repeat(768), M1: 'b'.repeat(64), srpSessionToken: 'x'.repeat(50) },
      },
    });
    await adminActionHandler(nonBlazeBroadcast.req, nonBlazeBroadcast.res);
    expect(nonBlazeBroadcast.getResult().statusCode).toBe(404);

    // 3. Seeded `blaze` logs in & publishes official OutPostChat bot announcement via SRP-6a -> 200
    const loginSrp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const blazeLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'blaze',
        A: loginSrp.A,
        M1: loginSrp.M1,
        srpSessionToken: loginSrp.srpSessionToken,
      },
    });
    await loginHandler(blazeLogin.req, blazeLogin.res);
    const blazeCookies = extractCookies(blazeLogin.getResult().outHeaders);

    const reauthSrp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const botPost = createMockReqRes({
      method: 'POST',
      cookies: blazeCookies,
      headers: { 'x-outpost-csrf': blazeCookies.outpost_csrf },
      body: {
        action: 'send_bot_announcement',
        text: 'Security update v2.0 deployed!',
        reauthSrp: {
          A: reauthSrp.A,
          M1: reauthSrp.M1,
          srpSessionToken: reauthSrp.srpSessionToken,
        },
      },
    });
    await adminActionHandler(botPost.req, botPost.res);
    expect(botPost.getResult().statusCode).toBe(200);

    // 4. Regular user reads official announcement from /api/bot/announcements
    const botFeed = createMockReqRes({
      method: 'GET',
      cookies: userCookies,
    });
    await botAnnouncementsHandler(botFeed.req, botFeed.res);
    expect(botFeed.getResult().statusCode).toBe(200);
    const announcements = (
      botFeed.getResult().jsonBody as { announcements: Array<{ text: string }> }
    ).announcements;
    expect(announcements.some((a) => a.text === 'Security update v2.0 deployed!')).toBe(true);
    expect(getSandboxDb().system_settings.broadcast_banner).toBe('');
  });

  it('enforces mandatory SRP-6a login challenges, blocks replay/tampering, and atomically consumes one-time prekeys', async () => {
    const enroll = await createSrpEnrollment('chal_user', 'ChallengePass99!');
    const { generateUserKeyBundle } = await import('../../src/lib/crypto');
    const { generateOneTimePrekeys, generateSignedPrekey } = await import('../../src/lib/ratchet');
    const keys = await generateUserKeyBundle('ChallengePass99!');

    const chalSignup = createMockReqRes({
      method: 'POST',
      body: {
        username: 'chal_user',
        displayName: 'Challenge User',
        srpSalt: enroll.srpSalt,
        srpVerifier: enroll.srpVerifier,
        identityPublicKey: keys.identityPublicKey,
        signingPublicKey: keys.signingPublicKey,
        encryptedPrivateKeys: keys.encryptedPrivateKeys,
        keySalt: keys.keySalt,
      },
    });
    await signupHandler(chalSignup.req, chalSignup.res);
    expect(chalSignup.getResult().statusCode).toBe(201);
    const chalCookies = extractCookies(chalSignup.getResult().outHeaders);
    const chalUserId = (chalSignup.getResult().jsonBody as { user: { id: string } }).user.id;

    // 1. Missing challengeToken on /api/auth/login-init -> 400
    const missingChal = createMockReqRes({
      method: 'POST',
      body: { username: 'chal_user', A: 'a'.repeat(768) },
    });
    await loginInitHandler(missingChal.req, missingChal.res);
    expect(missingChal.getResult().statusCode).toBe(400);

    // 2. Missing srpSessionToken on /api/auth/login -> 400
    const missingSrpSession = createMockReqRes({
      method: 'POST',
      body: { username: 'chal_user', A: 'a'.repeat(768), M1: 'b'.repeat(64) },
    });
    await loginHandler(missingSrpSession.req, missingSrpSession.res);
    expect(missingSrpSession.getResult().statusCode).toBe(400);

    // 3. Full SRP-6a handshake succeeds and blocks replay of both challengeToken & srpSessionToken
    const srp = await runSrpHandshake('chal_user', 'ChallengePass99!');

    // Replaying challengeToken at login-init -> 403
    const replayInit = createMockReqRes({
      method: 'POST',
      body: { username: 'chal_user', A: srp.A, challengeToken: srp.challengeToken },
    });
    await loginInitHandler(replayInit.req, replayInit.res);
    expect(replayInit.getResult().statusCode).toBe(403);

    const firstLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'chal_user',
        A: srp.A,
        M1: srp.M1,
        srpSessionToken: srp.srpSessionToken,
      },
    });
    await loginHandler(firstLogin.req, firstLogin.res);
    expect(firstLogin.getResult().statusCode).toBe(200);

    // Replaying srpSessionToken at login -> 403
    const replayLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'chal_user',
        A: srp.A,
        M1: srp.M1,
        srpSessionToken: srp.srpSessionToken,
      },
    });
    await loginHandler(replayLogin.req, replayLogin.res);
    expect(replayLogin.getResult().statusCode).toBe(403);

    // Wrong password yields 401
    const wrongSrp = await runSrpHandshake('chal_user', 'WrongPass9999!');
    const badLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'chal_user',
        A: wrongSrp.A,
        M1: wrongSrp.M1,
        srpSessionToken: wrongSrp.srpSessionToken,
      },
    });
    await loginHandler(badLogin.req, badLogin.res);
    expect(badLogin.getResult().statusCode).toBe(401);

    // 4. Signed + One-Time Prekey upload & atomic single-consumption check
    const spk = generateSignedPrekey(keys.privateKeys.signingPrivateKey, 7);
    const opks = generateOneTimePrekeys(1);
    const uploadPrekeys = createMockReqRes({
      method: 'POST',
      cookies: chalCookies,
      headers: { 'x-outpost-csrf': chalCookies.outpost_csrf },
      body: {
        signedPrekeyId: spk.keyId,
        signedPrekeyPublic: spk.publicKey,
        signedPrekeySignature: spk.signature,
        oneTimePrekeys: [{ keyId: opks[0].keyId, publicKey: opks[0].publicKey }],
      },
    });
    await prekeysHandler(uploadPrekeys.req, uploadPrekeys.res);
    expect(uploadPrekeys.getResult().statusCode).toBe(200);

    const fetch1 = createMockReqRes({
      method: 'GET',
      cookies: chalCookies,
      query: { userId: chalUserId },
    });
    await prekeysHandler(fetch1.req, fetch1.res);
    expect(fetch1.getResult().statusCode).toBe(200);
    const b1 = fetch1.getResult().jsonBody as {
      available: boolean;
      bundle: { oneTimePrekey: { keyId: string } | null };
    };
    expect(b1.available).toBe(true);
    expect(b1.bundle.oneTimePrekey?.keyId).toBe(opks[0].keyId);

    // Second fetch returns null oneTimePrekey (consumed atomically)
    const fetch2 = createMockReqRes({
      method: 'GET',
      cookies: chalCookies,
      query: { userId: chalUserId },
    });
    await prekeysHandler(fetch2.req, fetch2.res);
    const b2 = fetch2.getResult().jsonBody as {
      available: boolean;
      bundle: { oneTimePrekey: { keyId: string } | null };
    };
    expect(b2.bundle.oneTimePrekey).toBeNull();

    // 5. Rotating signed prekey (or passing replaceAll) must purge stale old OPKs
    const staleOpks = generateOneTimePrekeys(1);
    const uploadRotatedOld = createMockReqRes({
      method: 'POST',
      cookies: chalCookies,
      headers: { 'x-outpost-csrf': chalCookies.outpost_csrf },
      body: {
        signedPrekeyId: spk.keyId,
        signedPrekeyPublic: spk.publicKey,
        signedPrekeySignature: spk.signature,
        oneTimePrekeys: [{ keyId: staleOpks[0].keyId, publicKey: staleOpks[0].publicKey }],
      },
    });
    await prekeysHandler(uploadRotatedOld.req, uploadRotatedOld.res);
    expect(uploadRotatedOld.getResult().statusCode).toBe(200);

    const spk2 = generateSignedPrekey(keys.privateKeys.signingPrivateKey, 8);
    const freshOpks = generateOneTimePrekeys(1);
    const uploadNewDevice = createMockReqRes({
      method: 'POST',
      cookies: chalCookies,
      headers: { 'x-outpost-csrf': chalCookies.outpost_csrf },
      body: {
        signedPrekeyId: spk2.keyId,
        signedPrekeyPublic: spk2.publicKey,
        signedPrekeySignature: spk2.signature,
        replaceAll: true,
        oneTimePrekeys: [{ keyId: freshOpks[0].keyId, publicKey: freshOpks[0].publicKey }],
      },
    });
    await prekeysHandler(uploadNewDevice.req, uploadNewDevice.res);
    expect(uploadNewDevice.getResult().statusCode).toBe(200);

    const fetchNew = createMockReqRes({
      method: 'GET',
      cookies: chalCookies,
      query: { userId: chalUserId },
    });
    await prekeysHandler(fetchNew.req, fetchNew.res);
    const bNew = fetchNew.getResult().jsonBody as {
      bundle: { signedPrekeyId: number; oneTimePrekey: { keyId: string } | null };
    };
    expect(bNew.bundle.signedPrekeyId).toBe(spk2.keyId);
    expect(bNew.bundle.oneTimePrekey?.keyId).toBe(freshOpks[0].keyId);

    const fetchAfterExhaust = createMockReqRes({
      method: 'GET',
      cookies: chalCookies,
      query: { userId: chalUserId },
    });
    await prekeysHandler(fetchAfterExhaust.req, fetchAfterExhaust.res);
    const bAfter = fetchAfterExhaust.getResult().jsonBody as {
      bundle: { oneTimePrekey: { keyId: string } | null };
    };
    expect(bAfter.bundle.oneTimePrekey).toBeNull();
  });

  it('enforces 4-hour device signup cooldown and bans both IP and device on admin ban_user', async () => {
    const devAId = 'device-aaaa-1111-2222-3333';
    const devAFp = 'a'.repeat(64);
    const devBId = 'device-bbbb-4444-5555-6666';
    const devBFp = 'b'.repeat(64);

    // 1. First signup from Device A on IP 10.0.0.1 -> 201 + sets outpost_did cookie
    const s1 = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.1',
        'x-outpost-device-id': devAId,
        'x-outpost-device-fp': devAFp,
      },
      body: {
        username: 'devuser_1',
        displayName: 'Device User 1',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(s1.req, s1.res);
    expect(s1.getResult().statusCode).toBe(201);
    const s1Cookies = extractCookies(s1.getResult().outHeaders);
    expect(s1Cookies.outpost_did).toBeTruthy();

    // 2. Second signup from same Device A (even via VPN/different IP) within 4h -> 429
    const s2 = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.99',
        'x-outpost-device-id': devAId,
        'x-outpost-device-fp': devAFp,
      },
      body: {
        username: 'devuser_2',
        displayName: 'Device User 2',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(s2.req, s2.res);
    expect(s2.getResult().statusCode).toBe(429);

    // 3. Incognito / cleared storage attempt (new deviceId, same deviceFingerprint) -> 429
    const s3 = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.1',
        'x-outpost-device-id': 'device-fresh-incognito-0001',
        'x-outpost-device-fp': devAFp,
      },
      body: {
        username: 'devuser_3',
        displayName: 'Incognito User',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(s3.req, s3.res);
    expect(s3.getResult().statusCode).toBe(429);

    // 4. Different device (Device B) on the SAME Wi-Fi IP 10.0.0.1 -> 201 allowed!
    const s4 = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.1',
        'x-outpost-device-id': devBId,
        'x-outpost-device-fp': devBFp,
      },
      body: {
        username: 'devuser_b',
        displayName: 'Device B User',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(s4.req, s4.res);
    expect(s4.getResult().statusCode).toBe(201);

    // 5. Expire Device A cooldown (> 4 hours) -> Device A can create a new account again -> 201
    const db = getSandboxDb();
    db.signup_cooldowns.forEach((c) => {
      c.expires_at = new Date(Date.now() - 1000).toISOString();
    });
    const s5 = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.5',
        'x-outpost-device-id': devAId,
        'x-outpost-device-fp': devAFp,
      },
      body: {
        username: 'devuser_after4h',
        displayName: 'After 4h User',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(s5.req, s5.res);
    expect(s5.getResult().statusCode).toBe(201);

    // 6. Admin `blaze` bans `devuser_b` -> bans IP (10.0.0.1) + Device B ID + Device B FP
    const blazeLoginSrp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const blazeLogin = createMockReqRes({
      method: 'POST',
      headers: { 'x-forwarded-for': '10.0.0.200' },
      body: {
        username: 'blaze',
        A: blazeLoginSrp.A,
        M1: blazeLoginSrp.M1,
        srpSessionToken: blazeLoginSrp.srpSessionToken,
      },
    });
    await loginHandler(blazeLogin.req, blazeLogin.res);
    expect(blazeLogin.getResult().statusCode).toBe(200);
    const blazeCookies = extractCookies(blazeLogin.getResult().outHeaders);

    const reauthSrp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const banReq = createMockReqRes({
      method: 'POST',
      cookies: blazeCookies,
      headers: {
        'x-outpost-csrf': blazeCookies.outpost_csrf,
        'x-forwarded-for': '10.0.0.200',
      },
      body: {
        action: 'ban_user',
        targetUsername: 'devuser_b',
        reason: 'Abuse',
        reauthSrp: {
          A: reauthSrp.A,
          M1: reauthSrp.M1,
          srpSessionToken: reauthSrp.srpSessionToken,
        },
      },
    });
    await adminActionHandler(banReq.req, banReq.res);
    expect(banReq.getResult().statusCode).toBe(200);

    // 7. Banned user tries to make a new account from same IP (with new device) -> 403
    const evaderSameIp = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.0.0.1',
        'x-outpost-device-id': 'device-cccc-7777-8888-9999',
        'x-outpost-device-fp': 'c'.repeat(64),
      },
      body: {
        username: 'evader_ip',
        displayName: 'Evader IP',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(evaderSameIp.req, evaderSameIp.res);
    expect(evaderSameIp.getResult().statusCode).toBe(403);

    // 8. Banned user tries to make a new account from same Device B (on new IP/VPN) -> 403
    const evaderSameDev = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '172.16.88.88',
        'x-outpost-device-id': devBId,
        'x-outpost-device-fp': devBFp,
      },
      body: {
        username: 'evader_dev',
        displayName: 'Evader Dev',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(evaderSameDev.req, evaderSameDev.res);
    expect(evaderSameDev.getResult().statusCode).toBe(403);
  });

  it('supports E2EE groups with mutable @username/name/bio/avatar and enforces membership IDOR guards', async () => {
    const mkUser = async (username: string) => {
      const r = createMockReqRes({
        method: 'POST',
        body: {
          username,
          displayName: username,
          ...SAMPLE_SRP,
          identityPublicKey: 'b'.repeat(44),
          signingPublicKey: 'c'.repeat(44),
          encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
          keySalt: 'd'.repeat(24),
        },
      });
      await signupHandler(r.req, r.res);
      return {
        cookies: extractCookies(r.getResult().outHeaders),
        userId: (r.getResult().jsonBody as { user: { id: string } }).user.id,
      };
    };

    const alice = await mkUser('grp_alice');
    const bob = await mkUser('grp_bob');
    const charlie = await mkUser('grp_charlie');

    // 1. Reserved / duplicate username rejected with 409
    const reservedGrp = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        name: 'Blaze Impostor',
        username: 'blaze',
        bio: 'fake',
        members: [{ userId: alice.userId, encryptedGroupKey: 'v1gk:wrapped_alice_key' }],
      },
    });
    await groupsHandler(reservedGrp.req, reservedGrp.res);
    expect(reservedGrp.getResult().statusCode).toBe(409);

    const userTakenGrp = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        name: 'Bob Taken',
        username: 'grp_bob',
        bio: 'dup',
        members: [{ userId: alice.userId, encryptedGroupKey: 'v1gk:wrapped_alice_key' }],
      },
    });
    await groupsHandler(userTakenGrp.req, userTakenGrp.res);
    expect(userTakenGrp.getResult().statusCode).toBe(409);

    // 2. Alice creates group with mutable metadata + Bob as member
    const createGrp = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        name: 'Cyber Ops',
        username: 'cyber_ops_1',
        bio: 'Initial group bio',
        avatarUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
        members: [
          { userId: alice.userId, encryptedGroupKey: 'v1gk:wrapped_alice_key' },
          { userId: bob.userId, encryptedGroupKey: 'v1gk:wrapped_bob_key' },
        ],
      },
    });
    await groupsHandler(createGrp.req, createGrp.res);
    expect([200, 201]).toContain(createGrp.getResult().statusCode);
    const createdConv = (
      createGrp.getResult().jsonBody as {
        conversation: { id: string; isGroup: boolean; peer: { username: string; displayName: string; bio: string } };
      }
    ).conversation;
    expect(createdConv.isGroup).toBe(true);
    expect(createdConv.peer.username).toBe('cyber_ops_1');

    const groupId = createdConv.id;

    // 3. Outsider Charlie cannot read or send messages to the group (IDOR 404)
    const charlieRead = createMockReqRes({
      method: 'GET',
      cookies: charlie.cookies,
      query: { conversationId: groupId },
    });
    await messagesHandler(charlieRead.req, charlieRead.res);
    expect(charlieRead.getResult().statusCode).toBe(404);

    const charlieSend = createMockReqRes({
      method: 'POST',
      cookies: charlie.cookies,
      headers: { 'x-outpost-csrf': charlie.cookies.outpost_csrf },
      body: {
        conversationId: groupId,
        clientMsgId: 'charlie-grp-1',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${groupId}:${charlie.userId}:charlie-grp-1`,
        signature: 's'.repeat(64),
      },
    });
    await messagesHandler(charlieSend.req, charlieSend.res);
    expect(charlieSend.getResult().statusCode).toBe(404);

    // 4. Bob (regular member) cannot update group info -> 403; owner Alice CAN change username/name/bio/avatar
    const bobEdit = createMockReqRes({
      method: 'PATCH',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'update_info', name: 'Hijacked' },
    });
    await groupByIdHandler(bobEdit.req, bobEdit.res);
    expect(bobEdit.getResult().statusCode).toBe(403);

    const aliceEdit = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      query: { id: groupId },
      body: {
        action: 'update_info',
        name: 'Cyber Ops Reloaded',
        username: 'cyber_ops_v2',
        bio: 'Updated bio text',
        avatarUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    });
    await groupByIdHandler(aliceEdit.req, aliceEdit.res);
    expect(aliceEdit.getResult().statusCode).toBe(200);
    const updatedGroup = (
      aliceEdit.getResult().jsonBody as {
        group: { name: string; username: string; bio: string; avatarUrl: string };
      }
    ).group;
    expect(updatedGroup.name).toBe('Cyber Ops Reloaded');
    expect(updatedGroup.username).toBe('cyber_ops_v2');
    expect(updatedGroup.bio).toBe('Updated bio text');

    // 5. Alice adds Charlie -> Charlie can now send & read; then Alice removes Charlie -> blocked again; Bob leaves
    const addCharlie = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      query: { id: groupId },
      body: {
        action: 'add_members',
        members: [{ userId: charlie.userId, encryptedGroupKey: 'v1gk:wrapped_charlie_key' }],
      },
    });
    await groupByIdHandler(addCharlie.req, addCharlie.res);
    expect(addCharlie.getResult().statusCode).toBe(200);

    const charlieSendOk = createMockReqRes({
      method: 'POST',
      cookies: charlie.cookies,
      headers: { 'x-outpost-csrf': charlie.cookies.outpost_csrf },
      body: {
        conversationId: groupId,
        clientMsgId: 'charlie-grp-2',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${groupId}:${charlie.userId}:charlie-grp-2`,
        signature: 's'.repeat(64),
      },
    });
    await messagesHandler(charlieSendOk.req, charlieSendOk.res);
    expect(charlieSendOk.getResult().statusCode).toBe(201);

    const removeCharlie = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'remove_member', userId: charlie.userId },
    });
    await groupByIdHandler(removeCharlie.req, removeCharlie.res);
    expect(removeCharlie.getResult().statusCode).toBe(200);

    const charlieAfterRemove = createMockReqRes({
      method: 'GET',
      cookies: charlie.cookies,
      query: { conversationId: groupId },
    });
    await messagesHandler(charlieAfterRemove.req, charlieAfterRemove.res);
    expect(charlieAfterRemove.getResult().statusCode).toBe(404);

    const bobLeave = createMockReqRes({
      method: 'PATCH',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'leave' },
    });
    await groupByIdHandler(bobLeave.req, bobLeave.res);
    expect(bobLeave.getResult().statusCode).toBe(200);
  });

  it('locks down all /api/* routes with 401 against direct browser opens, cookie-only curl, and cross-site bypasses (even for logged-in owner)', async () => {
    const aliceReq = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.99.1.1',
        'x-outpost-device-id': 'lock-device-aaaa-1111',
      },
      body: {
        username: 'lock_alice',
        displayName: 'Lock Alice',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(aliceReq.req, aliceReq.res);
    expect(aliceReq.getResult().statusCode).toBe(201);
    const aliceCookies = extractCookies(aliceReq.getResult().outHeaders);

    const bobReq = createMockReqRes({
      method: 'POST',
      headers: {
        'x-forwarded-for': '10.99.1.2',
        'x-outpost-device-id': 'lock-device-bbbb-2222',
      },
      body: {
        username: 'lock_bob',
        displayName: 'Lock Bob',
        ...SAMPLE_SRP,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(bobReq.req, bobReq.res);
    expect(bobReq.getResult().statusCode).toBe(201);

    const convReq = createMockReqRes({
      method: 'POST',
      cookies: aliceCookies,
      headers: { 'x-outpost-csrf': aliceCookies.outpost_csrf },
      body: { peerUsername: 'lock_bob' },
    });
    await conversationsHandler(convReq.req, convReq.res);
    expect(convReq.getResult().statusCode).toBe(200);
    const convId = (convReq.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    // 1. Logged-in owner opens /api/messages?... directly in browser tab -> 401 Unauthorized
    const directBrowserNav = createMockReqRes({
      method: 'GET',
      rawMode: true,
      url: `/api/messages?conversationId=${convId}`,
      query: { __path: 'messages', conversationId: convId },
      cookies: aliceCookies,
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'none',
      },
    });
    await apiRouter(directBrowserNav.req, directBrowserNav.res);
    expect(directBrowserNav.getResult().statusCode).toBe(401);

    // 2. Logged-in owner opens /api/conversations, /api/auth/me, /api/system/status directly -> 401
    for (const pathName of ['conversations', 'auth/me', 'system/status', 'users/search', 'bot/announcements']) {
      const bareOpen = createMockReqRes({
        method: 'GET',
        rawMode: true,
        url: `/api/${pathName}`,
        query: { __path: pathName },
        cookies: aliceCookies,
        headers: {
          accept: 'application/json',
        },
      });
      await apiRouter(bareOpen.req, bareOpen.res);
      expect(bareOpen.getResult().statusCode).toBe(401);
    }

    // 3. Even if attacker guesses X-OutPost-Client header, missing X-OutPost-CSRF on GET with session cookie -> 401
    const missingGetCsrf = createMockReqRes({
      method: 'GET',
      omitCsrf: true,
      url: `/api/messages?conversationId=${convId}`,
      query: { __path: 'messages', conversationId: convId },
      cookies: aliceCookies,
    });
    await apiRouter(missingGetCsrf.req, missingGetCsrf.res);
    expect(missingGetCsrf.getResult().statusCode).toBe(401);

    // 4. Spoofed Sec-Fetch-Dest: document OR Sec-Fetch-Site: cross-site even with all app headers + CSRF -> 401
    const spoofedFetchSite = createMockReqRes({
      method: 'GET',
      url: `/api/messages?conversationId=${convId}`,
      query: { __path: 'messages', conversationId: convId },
      cookies: aliceCookies,
      headers: {
        'x-outpost-csrf': aliceCookies.outpost_csrf,
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
    });
    await apiRouter(spoofedFetchSite.req, spoofedFetchSite.res);
    expect(spoofedFetchSite.getResult().statusCode).toBe(401);

    const directTenorDocNav = createMockReqRes({
      method: 'GET',
      rawMode: true,
      url: '/api/media/tenor-asset?url=https://media.tenor.com/x.gif',
      query: { __path: 'media/tenor-asset', url: 'https://media.tenor.com/x.gif' },
      cookies: aliceCookies,
      headers: {
        accept: 'text/html',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
      },
    });
    await apiRouter(directTenorDocNav.req, directTenorDocNav.res);
    expect(directTenorDocNav.getResult().statusCode).toBe(401);

    // 5. Legitimate OutPostChat app fetch with valid session + CSRF + X-OutPost-Client + same-origin headers -> 200
    const legitAppFetch = createMockReqRes({
      method: 'GET',
      url: `/api/messages?conversationId=${convId}`,
      query: { __path: 'messages', conversationId: convId },
      cookies: aliceCookies,
      headers: {
        'x-outpost-csrf': aliceCookies.outpost_csrf,
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
    });
    await apiRouter(legitAppFetch.req, legitAppFetch.res);
    expect(legitAppFetch.getResult().statusCode).toBe(200);
  });

  it('supports revocable group invite links, admin role promotion/demotion, encrypted poll voting, user blocking, and 4-week inactivity account purge', async () => {
    const mkUser = async (username: string, ip: string, devId: string) => {
      const r = createMockReqRes({
        method: 'POST',
        headers: { 'x-forwarded-for': ip, 'x-outpost-device-id': devId },
        body: {
          username,
          displayName: username,
          ...SAMPLE_SRP,
          identityPublicKey: 'b'.repeat(44),
          signingPublicKey: 'c'.repeat(44),
          encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
          keySalt: 'd'.repeat(24),
        },
      });
      await signupHandler(r.req, r.res);
      expect(r.getResult().statusCode).toBe(201);
      return {
        cookies: extractCookies(r.getResult().outHeaders),
        userId: (r.getResult().jsonBody as { user: { id: string } }).user.id,
      };
    };

    const owner = await mkUser('f_owner', '10.88.1.1', 'feat-dev-1111111111');
    const member = await mkUser('f_member', '10.88.1.2', 'feat-dev-2222222222');
    const outsider = await mkUser('f_outsider', '10.88.1.3', 'feat-dev-3333333333');

    // 1. Group invite links + Admin role promotion
    const createGrp = createMockReqRes({
      method: 'POST',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      body: {
        name: 'Squad HQ',
        username: 'squad_hq_1',
        bio: 'Test invite',
        members: [{ userId: owner.userId, encryptedGroupKey: 'v1gk:owner_wrapped_key' }],
      },
    });
    await groupsHandler(createGrp.req, createGrp.res);
    const groupId = (createGrp.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    const genInv = createMockReqRes({
      method: 'PATCH',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'generate_invite' },
    });
    await groupByIdHandler(genInv.req, genInv.res);
    expect(genInv.getResult().statusCode).toBe(200);
    const inviteToken = (genInv.getResult().jsonBody as { inviteToken: string }).inviteToken;
    expect(inviteToken).toBeTruthy();

    const previewInv = createMockReqRes({
      method: 'GET',
      cookies: member.cookies,
      query: { token: inviteToken },
    });
    await groupsJoinHandler(previewInv.req, previewInv.res);
    expect(previewInv.getResult().statusCode).toBe(200);
    expect((previewInv.getResult().jsonBody as { group: { username: string } }).group.username).toBe(
      'squad_hq_1'
    );

    const joinReq = createMockReqRes({
      method: 'POST',
      cookies: member.cookies,
      headers: { 'x-outpost-csrf': member.cookies.outpost_csrf },
      body: { token: inviteToken, encryptedGroupKey: 'v1gk:member_self_wrapped_key' },
    });
    await groupsJoinHandler(joinReq.req, joinReq.res);
    expect(joinReq.getResult().statusCode).toBe(200);

    // Owner promotes member to admin -> promoted admin can now update group info
    const promoteReq = createMockReqRes({
      method: 'PATCH',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'set_role', userId: member.userId, role: 'admin' },
    });
    await groupByIdHandler(promoteReq.req, promoteReq.res);
    expect(promoteReq.getResult().statusCode).toBe(200);

    const adminEdit = createMockReqRes({
      method: 'PATCH',
      cookies: member.cookies,
      headers: { 'x-outpost-csrf': member.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'update_info', bio: 'Updated by promoted admin' },
    });
    await groupByIdHandler(adminEdit.req, adminEdit.res);
    expect(adminEdit.getResult().statusCode).toBe(200);

    // Non-owner cannot promote/demote -> 403
    const demoteAttempt = createMockReqRes({
      method: 'PATCH',
      cookies: member.cookies,
      headers: { 'x-outpost-csrf': member.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'set_role', userId: member.userId, role: 'member' },
    });
    await groupByIdHandler(demoteAttempt.req, demoteAttempt.res);
    expect(demoteAttempt.getResult().statusCode).toBe(403);

    // Revoke invite link -> subsequent lookup returns 404
    const revokeReq = createMockReqRes({
      method: 'PATCH',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      query: { id: groupId },
      body: { action: 'revoke_invite' },
    });
    await groupByIdHandler(revokeReq.req, revokeReq.res);
    expect(revokeReq.getResult().statusCode).toBe(200);

    const deadInv = createMockReqRes({
      method: 'GET',
      cookies: outsider.cookies,
      query: { token: inviteToken },
    });
    await groupsJoinHandler(deadInv.req, deadInv.res);
    expect(deadInv.getResult().statusCode).toBe(404);

    // 2. Encrypted Group Poll vote
    const pollPost = createMockReqRes({
      method: 'POST',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      body: {
        conversationId: groupId,
        clientMsgId: 'poll-msg-1',
        ciphertext: 'cipher_poll_payload',
        iv: 'iv12345678901234',
        aad: `${groupId}:${owner.userId}:poll-msg-1`,
        signature: 's'.repeat(64),
      },
    });
    await messagesHandler(pollPost.req, pollPost.res);
    const pollMsgId = (pollPost.getResult().jsonBody as { message: { id: string } }).message.id;

    const voteReq = createMockReqRes({
      method: 'PATCH',
      cookies: member.cookies,
      headers: { 'x-outpost-csrf': member.cookies.outpost_csrf },
      query: { id: pollMsgId },
      body: { action: 'vote', optionIndices: [2, 0] },
    });
    await messageByIdHandler(voteReq.req, voteReq.res);
    expect(voteReq.getResult().statusCode).toBe(200);
    expect(
      (voteReq.getResult().jsonBody as { reactions: Record<string, string> }).reactions[
        member.userId
      ]
    ).toBe('poll:0,2');

    // 3. Block User enforcement (blocks DMs, new chats, and calls; unblock restores)
    const dmConv = createMockReqRes({
      method: 'POST',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      body: { peerUsername: 'f_outsider' },
    });
    await conversationsHandler(dmConv.req, dmConv.res);
    const dmConvId = (dmConv.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    const blockReq = createMockReqRes({
      method: 'POST',
      cookies: owner.cookies,
      headers: { 'x-outpost-csrf': owner.cookies.outpost_csrf },
      body: { userId: outsider.userId, action: 'block' },
    });
    await usersBlockHandler(blockReq.req, blockReq.res);
    expect(blockReq.getResult().statusCode).toBe(200);

    const blockedMsg = createMockReqRes({
      method: 'POST',
      cookies: outsider.cookies,
      headers: { 'x-outpost-csrf': outsider.cookies.outpost_csrf },
      body: {
        conversationId: dmConvId,
        clientMsgId: 'blk-msg-1',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${dmConvId}:${outsider.userId}:blk-msg-1`,
        signature: 's'.repeat(64),
      },
    });
    await messagesHandler(blockedMsg.req, blockedMsg.res);
    expect(blockedMsg.getResult().statusCode).toBe(403);

    const blockedCall = createMockReqRes({
      method: 'POST',
      cookies: outsider.cookies,
      headers: { 'x-outpost-csrf': outsider.cookies.outpost_csrf },
      body: {
        targetUserId: owner.userId,
        conversationId: dmConvId,
        signal: { type: 'call:invite', callId: 'c-blk', conversationId: dmConvId },
      },
    });
    await callSignalHandler(blockedCall.req, blockedCall.res);
    expect(blockedCall.getResult().statusCode).toBe(403);

    // 4. 4-week (28 days) inactivity permanently deletes stale account while preserving active accounts
    const db = getSandboxDb();
    const staleIso = new Date(Date.now() - INACTIVE_ACCOUNT_MS - 60_000).toISOString();
    const outRow = db.users.find((u) => u.id === outsider.userId)!;
    outRow.last_seen_at = staleIso;
    outRow.created_at = staleIso;

    const sweep = await purgeExpiredData(true);
    expect(sweep.purgedInactiveUsers).toBe(1);
    expect(db.users.some((u) => u.id === outsider.userId)).toBe(false);
    expect(db.users.some((u) => u.id === owner.userId)).toBe(true);
  });

  it('prevents prekey exhaustion/IDOR, reserves upload storage quota, and ignores spoofed mediaSizeBytes', async () => {
    const mkUser = async (username: string, ip: string, dev: string) => {
      const s = createMockReqRes({
        method: 'POST',
        headers: { 'x-forwarded-for': ip, 'x-outpost-device': dev },
        body: {
          username,
          displayName: username,
          ...SAMPLE_SRP,
          identityPublicKey: 'b'.repeat(44),
          signingPublicKey: 'c'.repeat(44),
          encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
          keySalt: 'd'.repeat(24),
        },
      });
      await signupHandler(s.req, s.res);
      expect(s.getResult().statusCode).toBe(201);
      return {
        cookies: extractCookies(s.getResult().outHeaders),
        userId: (s.getResult().jsonBody as { user: { id: string } }).user.id,
      };
    };

    const alice = await mkUser('pk_alice', '10.99.1.1', 'sec-dev-1111111111');
    const stranger = await mkUser('pk_stranger', '10.99.1.2', 'sec-dev-2222222222');

    // Stranger with no conversation cannot probe/drain Alice's prekeys -> 403
    const probeReq = createMockReqRes({
      method: 'GET',
      cookies: stranger.cookies,
      query: { userId: alice.userId },
    });
    await prekeysHandler(probeReq.req, probeReq.res);
    expect(probeReq.getResult().statusCode).toBe(403);

    // Per-pair prekey GET rate limit blocks rapid exhaustion (>6/min -> 429)
    const convReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { peerUsername: 'pk_stranger' },
    });
    await conversationsHandler(convReq.req, convReq.res);
    const convId = (convReq.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    let got429 = false;
    for (let i = 0; i < 8; i++) {
      const r = createMockReqRes({
        method: 'GET',
        cookies: stranger.cookies,
        query: { userId: alice.userId },
      });
      await prekeysHandler(r.req, r.res);
      if (r.getResult().statusCode === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);

    // Upload URL reserves pending quota so parallel upload-url calls cannot bypass 250 MB limit
    for (let i = 0; i < 10; i++) {
      const upReq = createMockReqRes({
        method: 'POST',
        cookies: stranger.cookies,
        headers: { 'x-outpost-csrf': stranger.cookies.outpost_csrf },
        body: { conversationId: convId, sizeBytes: 25 * 1024 * 1024 },
      });
      await uploadUrlHandler(upReq.req, upReq.res);
      expect(upReq.getResult().statusCode).toBe(200);
    }
    const overQuotaReq = createMockReqRes({
      method: 'POST',
      cookies: stranger.cookies,
      headers: { 'x-outpost-csrf': stranger.cookies.outpost_csrf },
      body: { conversationId: convId, sizeBytes: 1024 },
    });
    await uploadUrlHandler(overQuotaReq.req, overQuotaReq.res);
    expect(overQuotaReq.getResult().statusCode).toBe(413);

    // Sending a message pointing to an unuploaded blob returns 400
    const ghostMediaPath = `${convId}/${alice.userId}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.enc`;
    const ghostMsg = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: 'ghost-media-1',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${convId}:${alice.userId}:ghost-media-1`,
        signature: 's'.repeat(64),
        mediaStoragePath: ghostMediaPath,
        mediaSizeBytes: 1,
      },
    });
    await messagesHandler(ghostMsg.req, ghostMsg.res);
    expect(ghostMsg.getResult().statusCode).toBe(400);

    // Real upload + spoofed mediaSizeBytes: server records exact uploaded blob byteLength
    const realUp = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { conversationId: convId, sizeBytes: 2048 },
    });
    await uploadUrlHandler(realUp.req, realUp.res);
    expect(realUp.getResult().statusCode).toBe(200);
    const { storagePath } = realUp.getResult().jsonBody as { storagePath: string };

    const rawBlob = Buffer.alloc(1024, 7).toString('base64');
    const putBlob = createMockReqRes({
      method: 'PUT',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      query: { path: storagePath },
      body: rawBlob,
    });
    await sandboxBlobHandler(putBlob.req, putBlob.res);
    expect(putBlob.getResult().statusCode).toBe(200);

    const realMsg = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: 'spoof-size-1',
        ciphertext: 'cipher1234',
        iv: 'iv12345678901234',
        aad: `${convId}:${alice.userId}:spoof-size-1`,
        signature: 's'.repeat(64),
        mediaStoragePath: storagePath,
        mediaSizeBytes: 1, // Client lies and sends 1 byte instead of 1024
      },
    });
    await messagesHandler(realMsg.req, realMsg.res);
    expect(realMsg.getResult().statusCode).toBe(201);
    const savedMsg = (realMsg.getResult().jsonBody as { message: { mediaSizeBytes: number } })
      .message;
    expect(savedMsg.mediaSizeBytes).toBe(1024);
    const aliceRow = getSandboxDb().users.find((u) => u.id === alice.userId)!;
    expect(aliceRow.storage_bytes_used).toBe(1024);
  });

  it('allows blaze admin to grant/revoke Blue Tick verification on users and groups while returning 404 for non-blaze', async () => {
    const enroll = await createSrpEnrollment('bt_user', 'BlueTickPass99!');
    const uSignup = createMockReqRes({
      method: 'POST',
      headers: { 'x-forwarded-for': '10.77.1.1', 'x-outpost-device': 'bt-dev-1111111111' },
      body: {
        username: 'bt_user',
        displayName: 'Blue Tick User',
        srpSalt: enroll.srpSalt,
        srpVerifier: enroll.srpVerifier,
        identityPublicKey: 'b'.repeat(44),
        signingPublicKey: 'c'.repeat(44),
        encryptedPrivateKeys: '{"v":1,"alg":"argon2id-aes256gcm"}',
        keySalt: 'd'.repeat(24),
      },
    });
    await signupHandler(uSignup.req, uSignup.res);
    expect(uSignup.getResult().statusCode).toBe(201);
    const uCookies = extractCookies(uSignup.getResult().outHeaders);
    const uId = (uSignup.getResult().jsonBody as { user: { id: string } }).user.id;

    // Create a group by bt_user
    const gCreate = createMockReqRes({
      method: 'POST',
      cookies: uCookies,
      headers: { 'x-outpost-csrf': uCookies.outpost_csrf },
      body: {
        name: 'Verified Guild',
        username: 'verified_guild',
        members: [{ userId: uId, encryptedGroupKey: 'v1gk:wrapped' }],
      },
    });
    await groupsHandler(gCreate.req, gCreate.res);
    expect(gCreate.getResult().statusCode).toBe(201);

    // Non-blaze cannot invoke set_verified_badge -> 404
    const nonBlazeTry = createMockReqRes({
      method: 'POST',
      cookies: uCookies,
      headers: { 'x-outpost-csrf': uCookies.outpost_csrf },
      body: {
        action: 'set_verified_badge',
        targetUsername: 'bt_user',
        verified: true,
        reauthSrp: { A: 'a'.repeat(768), M1: 'b'.repeat(64), srpSessionToken: 'x'.repeat(50) },
      },
    });
    await adminActionHandler(nonBlazeTry.req, nonBlazeTry.res);
    expect(nonBlazeTry.getResult().statusCode).toBe(404);

    // Blaze logs in and verifies both @bt_user and @verified_guild
    const loginSrp = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const blazeLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'blaze',
        A: loginSrp.A,
        M1: loginSrp.M1,
        srpSessionToken: loginSrp.srpSessionToken,
      },
    });
    await loginHandler(blazeLogin.req, blazeLogin.res);
    const blazeCookies = extractCookies(blazeLogin.getResult().outHeaders);

    const srp1 = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const grantUser = createMockReqRes({
      method: 'POST',
      cookies: blazeCookies,
      headers: { 'x-outpost-csrf': blazeCookies.outpost_csrf },
      body: {
        action: 'set_verified_badge',
        targetUsername: '@bt_user',
        verified: true,
        reauthSrp: { A: srp1.A, M1: srp1.M1, srpSessionToken: srp1.srpSessionToken },
      },
    });
    await adminActionHandler(grantUser.req, grantUser.res);
    expect(grantUser.getResult().statusCode).toBe(200);
    expect(getSandboxDb().users.find((u) => u.username === 'bt_user')?.is_verified).toBe(true);

    const srp2 = await runSrpHandshake('blaze', 'BlazeSuperStrongPassword99!');
    const grantGroup = createMockReqRes({
      method: 'POST',
      cookies: blazeCookies,
      headers: { 'x-outpost-csrf': blazeCookies.outpost_csrf },
      body: {
        action: 'set_verified_badge',
        targetUsername: 'verified_guild',
        verified: true,
        reauthSrp: { A: srp2.A, M1: srp2.M1, srpSessionToken: srp2.srpSessionToken },
      },
    });
    await adminActionHandler(grantGroup.req, grantGroup.res);
    expect(grantGroup.getResult().statusCode).toBe(200);
    expect(getSandboxDb().groups.find((g) => g.username === 'verified_guild')?.is_verified).toBe(true);
  });

  it('supports zero-knowledge 12-word recovery kit setup, SRP password recovery, and replay rejection', async () => {
    const enroll = await createSrpEnrollment('rec_user', 'OldPass1234!');
    const signupReq = createMockReqRes({
      method: 'POST',
      headers: { 'x-forwarded-for': '10.88.1.1', 'x-outpost-device': 'rec-dev-1111111111' },
      body: {
        username: 'rec_user',
        displayName: 'Recovery User',
        srpSalt: enroll.srpSalt,
        srpVerifier: enroll.srpVerifier,
        identityPublicKey: 'pk'.repeat(16),
        signingPublicKey: 'sp'.repeat(16),
        encryptedPrivateKeys: 'argon2id-aes256gcm:old:ct',
        keySalt: 'k'.repeat(32),
      },
    });
    await signupHandler(signupReq.req, signupReq.res);
    expect(signupReq.getResult().statusCode).toBe(201);
    const oldCookies = extractCookies(signupReq.getResult().outHeaders);

    // Setup recovery material for existing account
    const phrase = generateRecoveryPhrase();
    const recMat = await createRecoveryMaterial(
      'rec_user',
      { identityPrivateKey: 'id-priv', signingPrivateKey: 'sig-priv' },
      phrase
    );
    const setupReq = createMockReqRes({
      method: 'POST',
      cookies: oldCookies,
      headers: { 'x-outpost-csrf': oldCookies.outpost_csrf },
      body: {
        action: 'setup',
        recoverySrpSalt: recMat.recoverySrpSalt,
        recoverySrpVerifier: recMat.recoverySrpVerifier,
        recoveryEncryptedKeys: recMat.recoveryEncryptedKeys,
        recoveryKeySalt: recMat.recoveryKeySalt,
      },
    });
    await authRecoveryHandler(setupReq.req, setupReq.res);
    expect(setupReq.getResult().statusCode).toBe(200);

    // Challenge + recovery init
    const chalReq = createMockReqRes({ method: 'GET', query: { username: 'rec_user' } });
    await challengeHandler(chalReq.req, chalReq.res);
    const { challengeToken } = chalReq.getResult().jsonBody as { challengeToken: string };

    const { a, AHex } = await startClientSrpLogin();
    const recInit = createMockReqRes({
      method: 'POST',
      body: { action: 'init', username: 'rec_user', A: AHex, challengeToken },
    });
    await authRecoveryHandler(recInit.req, recInit.res);
    expect(recInit.getResult().statusCode).toBe(200);
    const { srpSalt: recoverySrpSalt, B, srpSessionToken, recoveryEncryptedKeys, recoveryKeySalt } =
      recInit.getResult().jsonBody as {
        srpSalt: string;
        B: string;
        srpSessionToken: string;
        recoveryEncryptedKeys: string;
        recoveryKeySalt: string;
      };
    expect(recoveryEncryptedKeys).toBe(recMat.recoveryEncryptedKeys);
    expect(recoveryKeySalt).toBe(recMat.recoveryKeySalt);

    // Complete recovery with wrong secret must fail 401
    const wrongFinish = await finishClientSrpLogin({
      username: 'rec_user',
      password: 'wrong recovery phrase secret',
      srpSaltHex: recoverySrpSalt,
      a,
      AHex,
      BHex: B,
    });
    const badComplete = createMockReqRes({
      method: 'POST',
      body: {
        action: 'complete',
        username: 'rec_user',
        A: AHex,
        M1: wrongFinish.M1Hex,
        srpSessionToken,
        newSrpSalt: 'c'.repeat(32),
        newSrpVerifier: 'd'.repeat(768),
        newEncryptedPrivateKeys: 'argon2id-aes256gcm:new:ct',
        newKeySalt: 'z'.repeat(32),
      },
    });
    await authRecoveryHandler(badComplete.req, badComplete.res);
    expect(badComplete.getResult().statusCode).toBe(401);

    // Re-init and complete with real recovery secret
    const chal2 = createMockReqRes({ method: 'GET', query: { username: 'rec_user' } });
    await challengeHandler(chal2.req, chal2.res);
    const { challengeToken: ct2 } = chal2.getResult().jsonBody as { challengeToken: string };
    const { a: a2, AHex: AHex2 } = await startClientSrpLogin();
    const recInit2 = createMockReqRes({
      method: 'POST',
      body: { action: 'init', username: 'rec_user', A: AHex2, challengeToken: ct2 },
    });
    await authRecoveryHandler(recInit2.req, recInit2.res);
    const init2Body = recInit2.getResult().jsonBody as {
      srpSalt: string;
      B: string;
      srpSessionToken: string;
    };

    const newEnroll = await createSrpEnrollment('rec_user', 'RecoveredNewPass99!');
    const goodFinish = await finishClientSrpLogin({
      username: 'rec_user',
      password: deriveRecoveryKdfSecret(phrase),
      srpSaltHex: init2Body.srpSalt,
      a: a2,
      AHex: AHex2,
      BHex: init2Body.B,
    });
    const goodComplete = createMockReqRes({
      method: 'POST',
      body: {
        action: 'complete',
        username: 'rec_user',
        A: AHex2,
        M1: goodFinish.M1Hex,
        srpSessionToken: init2Body.srpSessionToken,
        newSrpSalt: newEnroll.srpSalt,
        newSrpVerifier: newEnroll.srpVerifier,
        newEncryptedPrivateKeys: 'argon2id-aes256gcm:new:ct',
        newKeySalt: 'n'.repeat(32),
      },
    });
    await authRecoveryHandler(goodComplete.req, goodComplete.res);
    expect(goodComplete.getResult().statusCode).toBe(200);
    expect((goodComplete.getResult().jsonBody as { M2: string }).M2).toBe(goodFinish.expectedM2Hex);

    // Old password login fails (401) while new password succeeds (200)
    const oldSrp = await runSrpHandshake('rec_user', 'OldPass1234!');
    const verifyOldLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'rec_user',
        A: oldSrp.A,
        M1: oldSrp.M1,
        srpSessionToken: oldSrp.srpSessionToken,
      },
    });
    await loginHandler(verifyOldLogin.req, verifyOldLogin.res);
    expect(verifyOldLogin.getResult().statusCode).toBe(401);
    const newSrp = await runSrpHandshake('rec_user', 'RecoveredNewPass99!');
    const verifyNewLogin = createMockReqRes({
      method: 'POST',
      body: {
        username: 'rec_user',
        A: newSrp.A,
        M1: newSrp.M1,
        srpSessionToken: newSrp.srpSessionToken,
      },
    });
    await loginHandler(verifyNewLogin.req, verifyNewLogin.res);
    expect(verifyNewLogin.getResult().statusCode).toBe(200);
  });

  it('hides future scheduled messages from recipients until due/sent now and preserves silent send flags', async () => {
    const mk = async (uname: string, idx: number) => {
      const s = createMockReqRes({
        method: 'POST',
        headers: {
          'x-forwarded-for': `10.89.1.${idx}`,
          'x-outpost-device': `sched-dev-${idx}-111111`,
        },
        body: {
          username: uname,
          displayName: uname,
          srpSalt: SAMPLE_SRP.srpSalt,
          srpVerifier: SAMPLE_SRP.srpVerifier,
          identityPublicKey: `${uname}-pk`.padEnd(32, 'x'),
          signingPublicKey: `${uname}-sp`.padEnd(32, 'y'),
          encryptedPrivateKeys: 'argon2id-aes256gcm:s:c',
          keySalt: 'k'.repeat(32),
        },
      });
      await signupHandler(s.req, s.res);
      const res = s.getResult();
      expect(res.statusCode).toBe(201);
      return {
        userId: (res.jsonBody as { user: { id: string } }).user.id,
        cookies: extractCookies(res.outHeaders),
      };
    };

    const alice = await mk('sched_alice', 1);
    const bob = await mk('sched_bob', 2);

    const cReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: { peerUsername: 'sched_bob' },
    });
    await conversationsHandler(cReq.req, cReq.res);
    expect(cReq.getResult().statusCode).toBe(200);
    const convId = (cReq.getResult().jsonBody as { conversation: { id: string } }).conversation.id;

    // 0. Regular message with scheduledFor: null must succeed (regression guard)
    const normalReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: '22222222-2222-4222-8222-222222222200',
        ciphertext: 'cipher-normal-123',
        iv: 'iv12345678901233',
        aad: `${convId}:${alice.userId}:22222222-2222-4222-8222-222222222200`,
        signature: 's'.repeat(64),
        silent: false,
        scheduledFor: null,
      },
    });
    await messagesHandler(normalReq.req, normalReq.res);
    expect(normalReq.getResult().statusCode).toBe(201);

    // 1. Send silent message
    const silentReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: '22222222-2222-4222-8222-222222222201',
        ciphertext: 'cipher-silent-123',
        iv: 'iv12345678901234',
        aad: `${convId}:${alice.userId}:22222222-2222-4222-8222-222222222201`,
        signature: 's'.repeat(64),
        silent: true,
      },
    });
    await messagesHandler(silentReq.req, silentReq.res);
    expect(silentReq.getResult().statusCode).toBe(201);
    expect(
      (silentReq.getResult().jsonBody as { message: { isSilent?: boolean } }).message.isSilent
    ).toBe(true);

    // 2. Schedule message 1 hour in the future
    const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const schedReq = createMockReqRes({
      method: 'POST',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      body: {
        conversationId: convId,
        clientMsgId: '22222222-2222-4222-8222-222222222202',
        ciphertext: 'cipher-sched-1234',
        iv: 'iv12345678901235',
        aad: `${convId}:${alice.userId}:22222222-2222-4222-8222-222222222202`,
        signature: 's'.repeat(64),
        scheduledFor: futureIso,
      },
    });
    await messagesHandler(schedReq.req, schedReq.res);
    expect(schedReq.getResult().statusCode).toBe(201);
    const schedId = (schedReq.getResult().jsonBody as { message: { id: string } }).message.id;

    // Alice sees 3 messages (normal + silent + pending scheduled)
    const aliceList = createMockReqRes({
      method: 'GET',
      cookies: alice.cookies,
      query: { conversationId: convId },
    });
    await messagesHandler(aliceList.req, aliceList.res);
    expect((aliceList.getResult().jsonBody as { messages: unknown[] }).messages).toHaveLength(3);

    // Bob ONLY sees 2 messages (normal + silent) while scheduled message is in the future
    const bobListBefore = createMockReqRes({
      method: 'GET',
      cookies: bob.cookies,
      query: { conversationId: convId },
    });
    await messagesHandler(bobListBefore.req, bobListBefore.res);
    expect((bobListBefore.getResult().jsonBody as { messages: unknown[] }).messages).toHaveLength(2);

    // Bob cannot force-dispatch Alice's scheduled message -> 403
    const bobSendNow = createMockReqRes({
      method: 'PATCH',
      cookies: bob.cookies,
      headers: { 'x-outpost-csrf': bob.cookies.outpost_csrf },
      query: { id: schedId },
      body: { action: 'send_now' },
    });
    await messageByIdHandler(bobSendNow.req, bobSendNow.res);
    expect(bobSendNow.getResult().statusCode).toBe(403);

    // Alice clicks "Send Now" -> Bob immediately receives it
    const aliceSendNow = createMockReqRes({
      method: 'PATCH',
      cookies: alice.cookies,
      headers: { 'x-outpost-csrf': alice.cookies.outpost_csrf },
      query: { id: schedId },
      body: { action: 'send_now' },
    });
    await messageByIdHandler(aliceSendNow.req, aliceSendNow.res);
    expect(aliceSendNow.getResult().statusCode).toBe(200);

    const bobListAfter = createMockReqRes({
      method: 'GET',
      cookies: bob.cookies,
      query: { conversationId: convId },
    });
    await messagesHandler(bobListAfter.req, bobListAfter.res);
    expect((bobListAfter.getResult().jsonBody as { messages: unknown[] }).messages).toHaveLength(3);
  });
});
