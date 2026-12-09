import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const blockSchema = z
  .object({
    userId: z.string().regex(/^[0-9a-f-]{36}$/i),
    action: z.enum(['block', 'unblock']),
  })
  .strict();

/**
 * Checks whether either user has blocked the other. Returns { blockedByMe, blockedMe }.
 * Gracefully degrades to { false, false } if `blocked_users` table is not migrated yet.
 */
export async function checkPairBlockedSupabase(
  sb: SupabaseClient,
  myId: string,
  peerId: string
): Promise<{ blockedByMe: boolean; blockedMe: boolean }> {
  try {
    const { data, error } = await sb
      .from('blocked_users')
      .select('blocker_id, blocked_id')
      .or(
        `and(blocker_id.eq.${myId},blocked_id.eq.${peerId}),and(blocker_id.eq.${peerId},blocked_id.eq.${myId})`
      );
    if (error || !data) return { blockedByMe: false, blockedMe: false };
    return {
      blockedByMe: data.some((r) => r.blocker_id === myId && r.blocked_id === peerId),
      blockedMe: data.some((r) => r.blocker_id === peerId && r.blocked_id === myId),
    };
  } catch {
    return { blockedByMe: false, blockedMe: false };
  }
}

export function checkPairBlockedSandbox(
  myId: string,
  peerId: string
): { blockedByMe: boolean; blockedMe: boolean } {
  const db = getSandboxDb();
  return {
    blockedByMe: db.blocked_users.some((b) => b.blocker_id === myId && b.blocked_id === peerId),
    blockedMe: db.blocked_users.some((b) => b.blocker_id === peerId && b.blocked_id === myId),
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (req.method === 'GET') {
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: rows, error } = await sb
        .from('blocked_users')
        .select('blocked_id')
        .eq('blocker_id', auth.user.id);
      if (error || !rows || rows.length === 0) {
        return res.status(200).json({ blockedIds: [], blockedUsers: [] });
      }
      const blockedIds = rows.map((r) => r.blocked_id);
      const { data: users } = await sb
        .from('users')
        .select('id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, last_seen_at')
        .in('id', blockedIds);

      return res.status(200).json({
        blockedIds,
        blockedUsers: (users ?? []).map((u) => ({
          id: u.id,
          username: u.username,
          displayName: u.display_name,
          bio: u.bio,
          avatarUrl: u.avatar_url,
          isVerified: u.username === 'blaze' || u.role === 'SUPER_ADMIN',
          identityPublicKey: u.identity_public_key,
          signingPublicKey: u.signing_public_key,
          lastSeenAt: u.last_seen_at,
        })),
      });
    }

    const db = getSandboxDb();
    const blockedIds = db.blocked_users
      .filter((b) => b.blocker_id === auth.user.id)
      .map((b) => b.blocked_id);
    const blockedSet = new Set(blockedIds);
    const blockedUsers = db.users
      .filter((u) => blockedSet.has(u.id))
      .map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        bio: u.bio,
        avatarUrl: u.avatar_url,
        isVerified: u.username === 'blaze' || u.role === 'SUPER_ADMIN',
        identityPublicKey: u.identity_public_key,
        signingPublicKey: u.signing_public_key,
        lastSeenAt: u.last_seen_at,
      }));
    return res.status(200).json({ blockedIds, blockedUsers });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    const parsed = blockSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid block request' });
    }
    const { userId, action } = parsed.data;
    if (userId === auth.user.id) {
      return res.status(400).json({ error: 'Cannot block yourself' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (action === 'block') {
        const { error } = await sb
          .from('blocked_users')
          .upsert(
            { blocker_id: auth.user.id, blocked_id: userId },
            { onConflict: 'blocker_id,blocked_id', ignoreDuplicates: true }
          );
        if (error) {
          return res.status(503).json({ error: 'Block table is not set up in Supabase yet.' });
        }
      } else {
        await sb
          .from('blocked_users')
          .delete()
          .eq('blocker_id', auth.user.id)
          .eq('blocked_id', userId);
      }
      return res.status(200).json({ ok: true, blocked: action === 'block', userId });
    }

    const db = getSandboxDb();
    if (action === 'block') {
      if (!db.blocked_users.some((b) => b.blocker_id === auth.user.id && b.blocked_id === userId)) {
        db.blocked_users.push({
          id: crypto.randomUUID(),
          blocker_id: auth.user.id,
          blocked_id: userId,
          created_at: new Date().toISOString(),
        });
      }
    } else {
      db.blocked_users = db.blocked_users.filter(
        (b) => !(b.blocker_id === auth.user.id && b.blocked_id === userId)
      );
    }
    return res.status(200).json({ ok: true, blocked: action === 'block', userId });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
