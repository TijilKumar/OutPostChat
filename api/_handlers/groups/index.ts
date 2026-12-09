import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const RESERVED_USERNAMES = new Set(['blaze', 'outpostchat', 'admin', 'support', 'system']);

const createGroupSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f-]{36}$/i, 'Invalid group ID').optional(),
    name: z.string().trim().min(1, 'Group name is required').max(60),
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/, 'Group @username must be 3-24 lowercase letters, numbers, or underscores'),
    bio: z.string().trim().max(200).optional(),
    avatarUrl: z
      .string()
      .max(350_000)
      .regex(
        /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/,
        'Group avatar must be a stripped WebP, PNG, or JPEG data image'
      )
      .nullable()
      .optional(),
    members: z
      .array(
        z
          .object({
            userId: z.string().regex(/^[0-9a-f-]{36}$/i),
            encryptedGroupKey: z.string().min(10).max(2000),
          })
          .strict()
      )
      .min(1)
      .max(50),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const parsed = createGroupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid group data' });
  }

  const { name, username, bio = '', avatarUrl = null, members } = parsed.data;
  if (RESERVED_USERNAMES.has(username)) {
    return res.status(409).json({ error: `Username @${username} is reserved` });
  }

  const selfEntry = members.find((m) => m.userId === auth.user.id);
  if (!selfEntry) {
    return res.status(400).json({ error: 'Creator encrypted group key is required' });
  }

  const groupId = parsed.data.id ?? crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const uniqueMemberIds = Array.from(new Set(members.map((m) => m.userId)));

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    const [{ data: takenUser }, { data: takenGroup, error: grpCheckErr }] = await Promise.all([
      sb.from('users').select('id').eq('username', username).maybeSingle(),
      sb.from('groups').select('id').eq('username', username).maybeSingle(),
    ]);

    if (grpCheckErr) {
      return res.status(503).json({
        error: 'Group tables are not set up in Supabase yet. Run supabase/schema.sql first.',
      });
    }
    if (takenUser || takenGroup) {
      return res.status(409).json({ error: `@${username} is already taken` });
    }

    const { data: validUsers } = await sb
      .from('users')
      .select('*')
      .in('id', uniqueMemberIds)
      .eq('is_banned', false);

    const validMap = new Map((validUsers ?? []).map((u) => [u.id, u]));
    if (!validMap.has(auth.user.id)) {
      return res.status(400).json({ error: 'Invalid creator account' });
    }

    const { error: insertGrpErr } = await sb.from('groups').insert({
      id: groupId,
      username,
      name,
      bio,
      avatar_url: avatarUrl,
      owner_id: auth.user.id,
      disappearing_seconds: 0,
      last_message_at: nowIso,
      created_at: nowIso,
    });

    if (insertGrpErr) {
      if (insertGrpErr.code === '23505') {
        return res.status(409).json({ error: `@${username} is already taken` });
      }
      return res.status(500).json({ error: 'Failed to create group' });
    }

    const memberRows = members
      .filter((m) => validMap.has(m.userId))
      .map((m) => ({
        group_id: groupId,
        user_id: m.userId,
        role: m.userId === auth.user.id ? 'owner' : 'member',
        encrypted_group_key: m.encryptedGroupKey,
        key_sender_id: auth.user.id,
        joined_at: nowIso,
      }));

    const { error: memErr } = await sb.from('group_members').insert(memberRows);
    if (memErr) {
      await sb.from('groups').delete().eq('id', groupId);
      return res.status(500).json({ error: 'Failed to add group members' });
    }

    const hydratedMembers = memberRows.map((mr) => {
      const u = validMap.get(mr.user_id)!;
      return {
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
        groupRole: mr.role,
      };
    });

    return res.status(201).json({
      conversation: {
        id: groupId,
        isGroup: true,
        groupRole: 'owner',
        encryptedGroupKey: selfEntry.encryptedGroupKey,
        keySenderId: auth.user.id,
        memberCount: hydratedMembers.length,
        members: hydratedMembers,
        peer: {
          id: groupId,
          username,
          displayName: name,
          bio,
          avatarUrl,
          identityPublicKey: '',
          signingPublicKey: '',
          lastSeenAt: nowIso,
        },
        disappearingSeconds: 0,
        lastMessageAt: nowIso,
        unreadCount: 0,
        lastMessage: null,
      },
    });
  }

  // Sandbox
  const db = getSandboxDb();
  if (
    db.users.some((u) => u.username === username) ||
    db.groups.some((g) => g.username === username)
  ) {
    return res.status(409).json({ error: `@${username} is already taken` });
  }

  db.groups.push({
    id: groupId,
    username,
    name,
    bio,
    avatar_url: avatarUrl,
    owner_id: auth.user.id,
    disappearing_seconds: 0,
    last_message_at: nowIso,
    created_at: nowIso,
  });

  const hydratedMembers = [];
  for (const m of members) {
    const u = db.users.find((x) => x.id === m.userId && !x.is_banned);
    if (!u) continue;
    const role: 'owner' | 'member' = m.userId === auth.user.id ? 'owner' : 'member';
    db.group_members.push({
      id: crypto.randomUUID(),
      group_id: groupId,
      user_id: u.id,
      role,
      encrypted_group_key: m.encryptedGroupKey,
      key_sender_id: auth.user.id,
      joined_at: nowIso,
    });
    hydratedMembers.push({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      bio: u.bio,
      avatarUrl: u.avatar_url,
      isVerified: Boolean(u.is_verified) || u.username === 'blaze' || u.role === 'SUPER_ADMIN',
      identityPublicKey: u.identity_public_key,
      signingPublicKey: u.signing_public_key,
      lastSeenAt: u.last_seen_at,
      groupRole: role,
    });
  }

  return res.status(201).json({
    conversation: {
      id: groupId,
      isGroup: true,
      groupRole: 'owner',
      encryptedGroupKey: selfEntry.encryptedGroupKey,
      keySenderId: auth.user.id,
      memberCount: hydratedMembers.length,
      members: hydratedMembers,
      peer: {
        id: groupId,
        username,
        displayName: name,
        bio,
        avatarUrl,
        identityPublicKey: '',
        signingPublicKey: '',
        lastSeenAt: nowIso,
      },
      disappearingSeconds: 0,
      lastMessageAt: nowIso,
      unreadCount: 0,
      lastMessage: null,
    },
  });
}
