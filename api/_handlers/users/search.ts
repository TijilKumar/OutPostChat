import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const rl = await checkRateLimit('search', auth.user.id);
  if (!rl.success) {
    return res.status(429).json({ error: 'Search rate limit exceeded' });
  }

  const rawQ = String(req.query.q ?? '').trim().toLowerCase().replace(/^@/, '');
  if (!/^[a-z0-9_]{1,24}$/.test(rawQ)) {
    return res.status(200).json({ users: [] });
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    // Escape LIKE/ILIKE wildcards (`_`, `%`, `\`) so `_` cannot act as wildcard enumeration
    const escapedPrefix = rawQ.replace(/[\\%_]/g, '\\$&');
    const [usersRes, groupsRes] = await Promise.all([
      sb
        .from('users')
        .select('*')
        .ilike('username', `${escapedPrefix}%`)
        .eq('is_banned', false)
        .neq('id', auth.user.id)
        .limit(15),
      sb
        .from('groups')
        .select('*')
        .ilike('username', `${escapedPrefix}%`)
        .limit(8),
    ]);

    if (usersRes.error) {
      return res.status(500).json({ error: 'Search failed' });
    }

    const matchingGroups = groupsRes.error ? [] : groupsRes.data ?? [];
    let memberGroupSet = new Set<string>();
    if (matchingGroups.length > 0) {
      const { data: myMem } = await sb
        .from('group_members')
        .select('group_id')
        .eq('user_id', auth.user.id)
        .in(
          'group_id',
          matchingGroups.map((g) => g.id)
        );
      memberGroupSet = new Set((myMem ?? []).map((m) => m.group_id));
    }

    return res.status(200).json({
      users: (usersRes.data ?? []).map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        bio: u.bio,
        avatarUrl: u.avatar_url,
        isVerified:
          Boolean((u as { is_verified?: boolean }).is_verified) ||
          u.username === 'blaze' ||
          u.role === 'SUPER_ADMIN',
        identityPublicKey: u.identity_public_key,
        signingPublicKey: u.signing_public_key,
        lastSeenAt: u.last_seen_at,
      })),
      groups: matchingGroups.map((g) => ({
        id: g.id,
        username: g.username,
        name: g.name,
        bio: g.bio,
        avatarUrl: g.avatar_url,
        isVerified: Boolean((g as { is_verified?: boolean }).is_verified),
        isMember: memberGroupSet.has(g.id),
      })),
    });
  }

  const db = getSandboxDb();
  const users = db.users
    .filter(
      (u) => !u.is_banned && u.id !== auth.user.id && u.username.startsWith(rawQ)
    )
    .slice(0, 15)
    .map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      bio: u.bio,
      avatarUrl: u.avatar_url,
      isVerified: Boolean(u.is_verified) || u.username === 'blaze' || u.role === 'SUPER_ADMIN',
      identityPublicKey: u.identity_public_key,
      signingPublicKey: u.signing_public_key,
      lastSeenAt: u.last_seen_at,
    }));

  const groups = db.groups
    .filter((g) => g.username.startsWith(rawQ))
    .slice(0, 8)
    .map((g) => ({
      id: g.id,
      username: g.username,
      name: g.name,
      bio: g.bio,
      avatarUrl: g.avatar_url,
      isVerified: Boolean(g.is_verified),
      isMember: db.group_members.some((m) => m.group_id === g.id && m.user_id === auth.user.id),
    }));

  return res.status(200).json({ users, groups });
}
