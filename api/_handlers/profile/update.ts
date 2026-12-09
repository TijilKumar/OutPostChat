import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const updateProfileSchema = z
  .object({
    displayName: z.string().trim().min(1).max(40).optional(),
    bio: z.string().trim().max(160).optional(),
    avatarUrl: z
      .string()
      .max(350_000)
      .regex(
        /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/,
        'Avatar must be a stripped WebP, PNG, or JPEG data image'
      )
      .nullable()
      .optional(),
  })
  .strict(); // Rejects any attempt to supply `username` or `role`!

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'PATCH') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const rl = await checkRateLimit('upload', `profile:${auth.user.id}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Profile update rate limit exceeded' });
  }

  const parsed = updateProfileSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid profile payload' });
  }

  const updates: Record<string, unknown> = {};
  if (parsed.data.displayName !== undefined) updates.display_name = parsed.data.displayName;
  if (parsed.data.bio !== undefined) updates.bio = parsed.data.bio;
  if (parsed.data.avatarUrl !== undefined) updates.avatar_url = parsed.data.avatarUrl;

  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data, error } = await sb
      .from('users')
      .update(updates)
      .eq('id', auth.user.id)
      .select('*')
      .single();

    if (error || !data) {
      return res.status(500).json({ error: 'Failed to update profile' });
    }
    return res.status(200).json({
      user: {
        id: data.id,
        username: data.username,
        displayName: data.display_name,
        bio: data.bio,
        avatarUrl: data.avatar_url,
        role: data.role,
        isVerified:
          Boolean((data as { is_verified?: boolean }).is_verified) ||
          data.username === 'blaze' ||
          data.role === 'SUPER_ADMIN',
        identityPublicKey: data.identity_public_key,
        signingPublicKey: data.signing_public_key,
        lastSeenAt: data.last_seen_at,
      },
    });
  }

  const db = getSandboxDb();
  const user = db.users.find((u) => u.id === auth.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (parsed.data.displayName !== undefined) user.display_name = parsed.data.displayName;
  if (parsed.data.bio !== undefined) user.bio = parsed.data.bio;
  if (parsed.data.avatarUrl !== undefined) user.avatar_url = parsed.data.avatarUrl;
  user.updated_at = new Date().toISOString();

  return res.status(200).json({
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      bio: user.bio,
      avatarUrl: user.avatar_url,
      role: user.role,
      isVerified: Boolean(user.is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
      identityPublicKey: user.identity_public_key,
      signingPublicKey: user.signing_public_key,
      lastSeenAt: user.last_seen_at,
    },
  });
}
