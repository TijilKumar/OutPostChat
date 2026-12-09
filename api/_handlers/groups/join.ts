import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const joinPostSchema = z
  .object({
    token: z.string().trim().regex(/^[a-f0-9]{16,64}$/i, 'Invalid invite token'),
    encryptedGroupKey: z.string().min(10).max(2000),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const rl = await checkRateLimit('search', `groupjoin:${auth.user.id}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many invite requests' });
  }

  if (req.method === 'GET') {
    const token = String(req.query.token ?? '').trim();
    if (!/^[a-f0-9]{16,64}$/i.test(token)) {
      return res.status(400).json({ error: 'Invalid invite link' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: grp, error } = await sb
        .from('groups')
        .select('id, username, name, bio, avatar_url')
        .eq('invite_token', token)
        .maybeSingle();

      if (error) {
        return res.status(503).json({ error: 'Invite links require schema migration first.' });
      }
      if (!grp) {
        return res.status(404).json({ error: 'Invite link is invalid or has been revoked' });
      }

      const [{ count }, { data: existing }] = await Promise.all([
        sb
          .from('group_members')
          .select('id', { count: 'exact', head: true })
          .eq('group_id', grp.id),
        sb
          .from('group_members')
          .select('id')
          .eq('group_id', grp.id)
          .eq('user_id', auth.user.id)
          .maybeSingle(),
      ]);

      return res.status(200).json({
        group: {
          id: grp.id,
          username: grp.username,
          name: grp.name,
          bio: grp.bio,
          avatarUrl: grp.avatar_url,
          memberCount: count ?? 1,
          alreadyMember: Boolean(existing),
        },
      });
    }

    const db = getSandboxDb();
    const grp = db.groups.find((g) => g.invite_token === token);
    if (!grp) {
      return res.status(404).json({ error: 'Invite link is invalid or has been revoked' });
    }
    const members = db.group_members.filter((m) => m.group_id === grp.id);
    const alreadyMember = members.some((m) => m.user_id === auth.user.id);
    return res.status(200).json({
      group: {
        id: grp.id,
        username: grp.username,
        name: grp.name,
        bio: grp.bio,
        avatarUrl: grp.avatar_url,
        memberCount: members.length,
        alreadyMember,
      },
    });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    const parsed = joinPostSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid join payload' });
    }

    const { token, encryptedGroupKey } = parsed.data;
    const nowIso = new Date().toISOString();

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: grp, error } = await sb
        .from('groups')
        .select('*')
        .eq('invite_token', token)
        .maybeSingle();
      if (error || !grp) {
        return res.status(404).json({ error: 'Invite link is invalid or has been revoked' });
      }

      const { data: existing } = await sb
        .from('group_members')
        .select('id, role, encrypted_group_key, key_sender_id')
        .eq('group_id', grp.id)
        .eq('user_id', auth.user.id)
        .maybeSingle();

      let myRole: 'owner' | 'admin' | 'member' = 'member';
      let myKey = encryptedGroupKey;
      let myKeySender = auth.user.id;

      if (existing) {
        myRole = existing.role as 'owner' | 'admin' | 'member';
        myKey = existing.encrypted_group_key;
        myKeySender = existing.key_sender_id;
      } else {
        const { count: memCount } = await sb
          .from('group_members')
          .select('id', { count: 'exact', head: true })
          .eq('group_id', grp.id);
        if ((memCount ?? 0) >= 100) {
          return res.status(400).json({ error: 'Group member limit reached (100)' });
        }
        const { error: insErr } = await sb.from('group_members').insert({
          group_id: grp.id,
          user_id: auth.user.id,
          role: 'member',
          encrypted_group_key: encryptedGroupKey,
          key_sender_id: auth.user.id,
          joined_at: nowIso,
        });
        if (insErr) {
          return res.status(500).json({ error: 'Could not join group' });
        }
      }

      const { data: rawMembers } = await sb
        .from('group_members')
        .select('user_id, role')
        .eq('group_id', grp.id);
      const userIds = (rawMembers ?? []).map((m) => m.user_id);
      const { data: users } =
        userIds.length > 0
          ? await sb
              .from('users')
              .select('*')
              .in('id', userIds)
          : { data: [] };
      const uMap = new Map((users ?? []).map((u) => [u.id, u]));
      const members = (rawMembers ?? [])
        .map((m) => {
          const u = uMap.get(m.user_id);
          if (!u) return null;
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
            groupRole: m.role as 'owner' | 'admin' | 'member',
          };
        })
        .filter(Boolean);

      return res.status(200).json({
        conversation: {
          id: grp.id,
          isGroup: true,
          groupRole: myRole,
          inviteToken: myRole === 'owner' || myRole === 'admin' ? grp.invite_token ?? null : null,
          encryptedGroupKey: myKey,
          keySenderId: myKeySender,
          memberCount: members.length,
          members,
          peer: {
            id: grp.id,
            username: grp.username,
            displayName: grp.name,
            bio: grp.bio,
            avatarUrl: grp.avatar_url,
            isVerified: Boolean((grp as { is_verified?: boolean }).is_verified),
            identityPublicKey: '',
            signingPublicKey: '',
            lastSeenAt: grp.last_message_at,
          },
          disappearingSeconds: grp.disappearing_seconds,
          lastMessageAt: grp.last_message_at,
          unreadCount: 0,
          lastMessage: null,
        },
      });
    }

    // Sandbox
    const db = getSandboxDb();
    const grp = db.groups.find((g) => g.invite_token === token);
    if (!grp) {
      return res.status(404).json({ error: 'Invite link is invalid or has been revoked' });
    }
    let existing = db.group_members.find(
      (m) => m.group_id === grp.id && m.user_id === auth.user.id
    );
    if (!existing) {
      const memCount = db.group_members.filter((m) => m.group_id === grp.id).length;
      if (memCount >= 100) {
        return res.status(400).json({ error: 'Group member limit reached (100)' });
      }
      existing = {
        id: crypto.randomUUID(),
        group_id: grp.id,
        user_id: auth.user.id,
        role: 'member',
        encrypted_group_key: encryptedGroupKey,
        key_sender_id: auth.user.id,
        joined_at: nowIso,
      };
      db.group_members.push(existing);
    }

    const grpMembers = db.group_members
      .filter((m) => m.group_id === grp.id)
      .map((m) => {
        const u = db.users.find((x) => x.id === m.user_id);
        if (!u) return null;
        return {
          id: u.id,
          username: u.username,
          displayName: u.display_name,
          bio: u.bio,
          avatarUrl: u.avatar_url,
          isVerified: Boolean(u.is_verified) || u.username === 'blaze' || u.role === 'SUPER_ADMIN',
          identityPublicKey: u.identity_public_key,
          signingPublicKey: u.signing_public_key,
          lastSeenAt: u.last_seen_at,
          groupRole: m.role,
        };
      })
      .filter(Boolean);

    return res.status(200).json({
      conversation: {
        id: grp.id,
        isGroup: true,
        groupRole: existing.role,
        inviteToken: existing.role === 'owner' || existing.role === 'admin' ? grp.invite_token ?? null : null,
        encryptedGroupKey: existing.encrypted_group_key,
        keySenderId: existing.key_sender_id,
        memberCount: grpMembers.length,
        members: grpMembers,
        peer: {
          id: grp.id,
          username: grp.username,
          displayName: grp.name,
          bio: grp.bio,
          avatarUrl: grp.avatar_url,
          isVerified: Boolean(grp.is_verified),
          identityPublicKey: '',
          signingPublicKey: '',
          lastSeenAt: grp.last_message_at,
        },
        disappearingSeconds: grp.disappearing_seconds,
        lastMessageAt: grp.last_message_at,
        unreadCount: 0,
        lastMessage: null,
      },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
