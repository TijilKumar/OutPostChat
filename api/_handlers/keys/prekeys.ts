import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ed25519 } from '@noble/curves/ed25519';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';
import { checkPairBlockedSandbox, checkPairBlockedSupabase } from '../users/block.js';

const uploadPrekeysSchema = z
  .object({
    signedPrekeyId: z.number().int().min(1).max(2_000_000_000),
    signedPrekeyPublic: z.string().min(32).max(128),
    signedPrekeySignature: z.string().min(64).max(200),
    replaceAll: z.boolean().optional(),
    oneTimePrekeys: z
      .array(
        z
          .object({
            keyId: z.string().min(4).max(64),
            publicKey: z.string().min(32).max(128),
          })
          .strict()
      )
      .max(30),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    const rl = await checkRateLimit('auth', `prekeys:${auth.user.id}`);
    if (!rl.success) {
      return res.status(429).json({ error: 'Prekey update rate limit exceeded' });
    }

    const parsed = uploadPrekeysSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid prekey bundle' });
    }

    const {
      signedPrekeyId,
      signedPrekeyPublic,
      signedPrekeySignature,
      replaceAll,
      oneTimePrekeys,
    } = parsed.data;

    // Verify Ed25519 signature over the signed prekey using the user's signingPublicKey
    try {
      const msg = new TextEncoder().encode(`spk:${signedPrekeyId}:${signedPrekeyPublic}`);
      const sigOk = ed25519.verify(
        Buffer.from(signedPrekeySignature, 'base64'),
        msg,
        Buffer.from(auth.user.signingPublicKey, 'base64')
      );
      if (!sigOk) {
        return res.status(400).json({ error: 'Invalid signed prekey Ed25519 signature' });
      }
    } catch {
      return res.status(400).json({ error: 'Malformed signed prekey signature' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: existingUser } = await sb
        .from('users')
        .select('signed_prekey_id')
        .eq('id', auth.user.id)
        .maybeSingle();

      const shouldPurgeOld =
        Boolean(replaceAll) || existingUser?.signed_prekey_id !== signedPrekeyId;

      if (shouldPurgeOld) {
        await sb.from('user_prekeys').delete().eq('user_id', auth.user.id);
      }

      await sb
        .from('users')
        .update({
          signed_prekey_id: signedPrekeyId,
          signed_prekey_public: signedPrekeyPublic,
          signed_prekey_signature: signedPrekeySignature,
        })
        .eq('id', auth.user.id);

      if (oneTimePrekeys.length > 0) {
        const rows = oneTimePrekeys.map((k) => ({
          user_id: auth.user.id,
          key_id: k.keyId,
          public_key: k.publicKey,
        }));
        await sb.from('user_prekeys').upsert(rows, { onConflict: 'user_id,key_id' });
      }
      return res.status(200).json({ ok: true, uploaded: oneTimePrekeys.length });
    }

    const db = getSandboxDb();
    const u = db.users.find((x) => x.id === auth.user.id);
    const shouldPurgeOld = Boolean(replaceAll) || u?.signed_prekey_id !== signedPrekeyId;
    if (shouldPurgeOld) {
      db.user_prekeys = db.user_prekeys.filter((p) => p.user_id !== auth.user.id);
    }
    if (u) {
      u.signed_prekey_id = signedPrekeyId;
      u.signed_prekey_public = signedPrekeyPublic;
      u.signed_prekey_signature = signedPrekeySignature;
    }
    const now = new Date().toISOString();
    for (const k of oneTimePrekeys) {
      if (!db.user_prekeys.some((p) => p.user_id === auth.user.id && p.key_id === k.keyId)) {
        db.user_prekeys.push({
          id: crypto.randomUUID(),
          user_id: auth.user.id,
          key_id: k.keyId,
          public_key: k.publicKey,
          created_at: now,
        });
      }
    }
    return res.status(200).json({ ok: true, uploaded: oneTimePrekeys.length });
  }

  if (req.method === 'GET') {
    const userId = String(req.query.userId ?? '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(userId)) {
      return res.status(400).json({ error: 'Invalid userId' });
    }

    const [globalRl, pairRl] = await Promise.all([
      checkRateLimit('prekey_get', auth.user.id),
      checkRateLimit('prekey_pair', `${auth.user.id}:${userId}`),
    ]);
    if (!globalRl.success || !pairRl.success) {
      return res.status(429).json({ error: 'Prekey fetch rate limit exceeded' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();

      if (userId !== auth.user.id) {
        const { blockedByMe, blockedMe } = await checkPairBlockedSupabase(sb, auth.user.id, userId);
        if (blockedByMe || blockedMe) {
          return res.status(403).json({ error: 'Prekey access denied' });
        }
        const [a, b] = auth.user.id < userId ? [auth.user.id, userId] : [userId, auth.user.id];
        const [{ data: sharedConv }, { data: myGroups }] = await Promise.all([
          sb
            .from('conversations')
            .select('id')
            .eq('participant_a', a)
            .eq('participant_b', b)
            .maybeSingle(),
          sb.from('group_members').select('group_id').eq('user_id', auth.user.id),
        ]);
        let sharesGroup = false;
        if (!sharedConv && myGroups && myGroups.length > 0) {
          const { data: peerGroup } = await sb
            .from('group_members')
            .select('group_id')
            .eq('user_id', userId)
            .in(
              'group_id',
              myGroups.map((g) => g.group_id)
            )
            .limit(1)
            .maybeSingle();
          sharesGroup = Boolean(peerGroup);
        }
        if (!sharedConv && !sharesGroup) {
          return res.status(403).json({ error: 'Start a conversation before requesting prekeys' });
        }
      }

      const { data: target } = await sb
        .from('users')
        .select(
          'id, identity_public_key, signing_public_key, signed_prekey_id, signed_prekey_public, signed_prekey_signature, is_banned'
        )
        .eq('id', userId)
        .maybeSingle();

      if (!target || target.is_banned) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (!target.signed_prekey_public || !target.signed_prekey_signature || !target.signed_prekey_id) {
        return res.status(200).json({ available: false });
      }

      // Pop & delete 1 one-time prekey atomically so it is never reused (prefer newest batch)
      const { data: candidate } = await sb
        .from('user_prekeys')
        .select('id, key_id, public_key')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      let oneTimePrekey: { keyId: string; publicKey: string } | null = null;
      if (candidate) {
        const { data: deleted } = await sb
          .from('user_prekeys')
          .delete()
          .eq('id', candidate.id)
          .select('key_id, public_key')
          .maybeSingle();
        if (deleted) {
          oneTimePrekey = { keyId: deleted.key_id, publicKey: deleted.public_key };
        }
      }

      return res.status(200).json({
        available: true,
        bundle: {
          userId: target.id,
          identityPublicKey: target.identity_public_key,
          signingPublicKey: target.signing_public_key,
          signedPrekeyId: target.signed_prekey_id,
          signedPrekeyPublic: target.signed_prekey_public,
          signedPrekeySignature: target.signed_prekey_signature,
          oneTimePrekey,
        },
      });
    }

    const db = getSandboxDb();
    if (userId !== auth.user.id) {
      const { blockedByMe, blockedMe } = checkPairBlockedSandbox(auth.user.id, userId);
      if (blockedByMe || blockedMe) {
        return res.status(403).json({ error: 'Prekey access denied' });
      }
      const [a, b] = auth.user.id < userId ? [auth.user.id, userId] : [userId, auth.user.id];
      const sharedConv = db.conversations.some((c) => c.participant_a === a && c.participant_b === b);
      const myGroupIds = new Set(
        db.group_members.filter((m) => m.user_id === auth.user.id).map((m) => m.group_id)
      );
      const sharesGroup = db.group_members.some(
        (m) => m.user_id === userId && myGroupIds.has(m.group_id)
      );
      if (!sharedConv && !sharesGroup) {
        return res.status(403).json({ error: 'Start a conversation before requesting prekeys' });
      }
    }
    const target = db.users.find((u) => u.id === userId && !u.is_banned);
    if (!target) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (!target.signed_prekey_public || !target.signed_prekey_signature || !target.signed_prekey_id) {
      return res.status(200).json({ available: false });
    }

    const idx = db.user_prekeys.findIndex((p) => p.user_id === userId);
    let oneTimePrekey: { keyId: string; publicKey: string } | null = null;
    if (idx >= 0) {
      const [popped] = db.user_prekeys.splice(idx, 1);
      oneTimePrekey = { keyId: popped.key_id, publicKey: popped.public_key };
    }

    return res.status(200).json({
      available: true,
      bundle: {
        userId: target.id,
        identityPublicKey: target.identity_public_key,
        signingPublicKey: target.signing_public_key,
        signedPrekeyId: target.signed_prekey_id,
        signedPrekeyPublic: target.signed_prekey_public,
        signedPrekeySignature: target.signed_prekey_signature,
        oneTimePrekey,
      },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
