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
    const { data, error } = await sb
      .from('users')
      .select('id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, last_seen_at')
      .ilike('username', `${escapedPrefix}%`)
      .eq('is_banned', false)
      .neq('id', auth.user.id)
      .limit(15);

    if (error) {
      return res.status(500).json({ error: 'Search failed' });
    }

    return res.status(200).json({
      users: (data ?? []).map((u) => ({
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

  const users = getSandboxDb()
    .users.filter(
      (u) => !u.is_banned && u.id !== auth.user.id && u.username.startsWith(rawQ)
    )
    .slice(0, 15)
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

  return res.status(200).json({ users });
}
