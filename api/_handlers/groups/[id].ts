import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const RESERVED_USERNAMES = new Set(['blaze', 'outpostchat', 'admin', 'support', 'system']);

const patchGroupSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('update_info'),
      name: z.string().trim().min(1).max(60).optional(),
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9_]{3,24}$/, 'Group @username must be 3-24 lowercase letters, numbers, or underscores')
        .optional(),
      bio: z.string().trim().max(200).optional(),
      avatarUrl: z
        .string()
        .max(350_000)
        .regex(
          /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/,
          'Avatar must be a stripped WebP, PNG, or JPEG data image'
        )
        .nullable()
        .optional(),
      disappearingSeconds: z.number().int().min(0).max(2_592_000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('add_members'),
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
        .max(30),
    })
    .strict(),
  z
    .object({
      action: z.literal('remove_member'),
      userId: z.string().regex(/^[0-9a-f-]{36}$/i),
    })
    .strict(),
  z
    .object({
      action: z.literal('set_role'),
      userId: z.string().regex(/^[0-9a-f-]{36}$/i),
      role: z.enum(['admin', 'member']),
    })
    .strict(),
  z
    .object({
      action: z.literal('generate_invite'),
    })
    .strict(),
  z
    .object({
      action: z.literal('revoke_invite'),
    })
    .strict(),
  z
    .object({
      action: z.literal('leave'),
    })
    .strict(),
]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const groupId = String(req.query.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(groupId)) {
    return res.status(400).json({ error: 'Invalid group ID' });
  }

  if (req.method === 'DELETE') {
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: grp } = await sb
        .from('groups')
        .select('id, owner_id')
        .eq('id', groupId)
        .maybeSingle();
      if (!grp) return res.status(404).json({ error: 'Group not found' });
      if (grp.owner_id !== auth.user.id) {
        return res.status(403).json({ error: 'Only the group owner can delete this group' });
      }
      await sb.from('groups').delete().eq('id', groupId);
      return res.status(200).json({ ok: true });
    }

    const db = getSandboxDb();
    const idx = db.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) return res.status(404).json({ error: 'Group not found' });
    if (db.groups[idx].owner_id !== auth.user.id) {
      return res.status(403).json({ error: 'Only the group owner can delete this group' });
    }
    db.groups.splice(idx, 1);
    db.group_members = db.group_members.filter((m) => m.group_id !== groupId);
    db.group_messages = db.group_messages.filter((m) => m.group_id !== groupId);
    return res.status(200).json({ ok: true });
  }

  if (req.method !== 'PATCH') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const parsed = patchGroupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid group update' });
  }

  const payload = parsed.data;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const [{ data: grp }, { data: membership }] = await Promise.all([
      sb.from('groups').select('*').eq('id', groupId).maybeSingle(),
      sb
        .from('group_members')
        .select('id, role')
        .eq('group_id', groupId)
        .eq('user_id', auth.user.id)
        .maybeSingle(),
    ]);

    if (!grp || !membership) {
      return res.status(404).json({ error: 'Group not found' });
    }

    const isAdmin = membership.role === 'owner' || membership.role === 'admin';

    if (payload.action === 'leave') {
      await sb.from('group_members').delete().eq('id', membership.id);
      if (membership.role === 'owner') {
        const { data: nextOwner } = await sb
          .from('group_members')
          .select('id, user_id')
          .eq('group_id', groupId)
          .order('joined_at', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (!nextOwner) {
          await sb.from('groups').delete().eq('id', groupId);
        } else {
          await Promise.all([
            sb.from('group_members').update({ role: 'owner' }).eq('id', nextOwner.id),
            sb.from('groups').update({ owner_id: nextOwner.user_id }).eq('id', groupId),
          ]);
        }
      }
      return res.status(200).json({ ok: true, left: true });
    }

    if (!isAdmin) {
      return res.status(403).json({ error: 'Only group admins can modify group settings' });
    }

    if (payload.action === 'update_info') {
      const updates: Record<string, unknown> = {};
      if (payload.name !== undefined) updates.name = payload.name;
      if (payload.bio !== undefined) updates.bio = payload.bio;
      if (payload.avatarUrl !== undefined) updates.avatar_url = payload.avatarUrl;
      if (payload.disappearingSeconds !== undefined) {
        updates.disappearing_seconds = payload.disappearingSeconds;
      }

      if (payload.username !== undefined && payload.username !== grp.username) {
        if (RESERVED_USERNAMES.has(payload.username)) {
          return res.status(409).json({ error: `Username @${payload.username} is reserved` });
        }
        const [{ data: uTaken }, { data: gTaken }] = await Promise.all([
          sb.from('users').select('id').eq('username', payload.username).maybeSingle(),
          sb
            .from('groups')
            .select('id')
            .eq('username', payload.username)
            .neq('id', groupId)
            .maybeSingle(),
        ]);
        if (uTaken || gTaken) {
          return res.status(409).json({ error: `@${payload.username} is already taken` });
        }
        updates.username = payload.username;
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'No changes provided' });
      }

      const { data: updated, error } = await sb
        .from('groups')
        .update(updates)
        .eq('id', groupId)
        .select('*')
        .single();

      if (error || !updated) {
        if (error?.code === '23505') {
          return res.status(409).json({ error: 'Group @username is already taken' });
        }
        return res.status(500).json({ error: 'Failed to update group info' });
      }

      return res.status(200).json({
        ok: true,
        group: {
          id: updated.id,
          username: updated.username,
          name: updated.name,
          bio: updated.bio,
          avatarUrl: updated.avatar_url,
          disappearingSeconds: updated.disappearing_seconds,
        },
      });
    }

    if (payload.action === 'add_members') {
      const targetIds = payload.members.map((m) => m.userId);
      const { data: users } = await sb
        .from('users')
        .select('id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, last_seen_at')
        .in('id', targetIds)
        .eq('is_banned', false);

      const validIds = new Set((users ?? []).map((u) => u.id));
      const rows = payload.members
        .filter((m) => validIds.has(m.userId))
        .map((m) => ({
          group_id: groupId,
          user_id: m.userId,
          role: 'member',
          encrypted_group_key: m.encryptedGroupKey,
          key_sender_id: auth.user.id,
          joined_at: new Date().toISOString(),
        }));

      if (rows.length === 0) {
        return res.status(400).json({ error: 'No valid users selected' });
      }

      await sb
        .from('group_members')
        .upsert(rows, { onConflict: 'group_id,user_id', ignoreDuplicates: true });

      return res.status(200).json({
        ok: true,
        addedMembers: (users ?? []).map((u) => ({
          id: u.id,
          username: u.username,
          displayName: u.display_name,
          bio: u.bio,
          avatarUrl: u.avatar_url,
          isVerified: u.username === 'blaze' || u.role === 'SUPER_ADMIN',
          identityPublicKey: u.identity_public_key,
          signingPublicKey: u.signing_public_key,
          lastSeenAt: u.last_seen_at,
          groupRole: 'member' as const,
        })),
      });
    }

    if (payload.action === 'remove_member') {
      if (payload.userId === grp.owner_id) {
        return res.status(403).json({ error: 'Cannot remove the group owner' });
      }
      if (membership.role !== 'owner') {
        const { data: targetMem } = await sb
          .from('group_members')
          .select('role')
          .eq('group_id', groupId)
          .eq('user_id', payload.userId)
          .maybeSingle();
        if (targetMem?.role === 'admin') {
          return res.status(403).json({ error: 'Only the group owner can remove an admin' });
        }
      }
      await sb
        .from('group_members')
        .delete()
        .eq('group_id', groupId)
        .eq('user_id', payload.userId);
      return res.status(200).json({ ok: true, removedUserId: payload.userId });
    }

    if (payload.action === 'set_role') {
      if (membership.role !== 'owner') {
        return res.status(403).json({ error: 'Only the group owner can manage admin roles' });
      }
      if (payload.userId === grp.owner_id) {
        return res.status(400).json({ error: 'Cannot change the owner role' });
      }
      await sb
        .from('group_members')
        .update({ role: payload.role })
        .eq('group_id', groupId)
        .eq('user_id', payload.userId);
      return res.status(200).json({ ok: true, userId: payload.userId, role: payload.role });
    }

    if (payload.action === 'generate_invite') {
      const inviteToken = crypto.randomBytes(16).toString('hex');
      const { error: invErr } = await sb
        .from('groups')
        .update({ invite_token: inviteToken })
        .eq('id', groupId);
      if (invErr) {
        return res.status(503).json({ error: 'Invite links require running the latest schema migration.' });
      }
      return res.status(200).json({ ok: true, inviteToken });
    }

    if (payload.action === 'revoke_invite') {
      await sb.from('groups').update({ invite_token: null }).eq('id', groupId);
      return res.status(200).json({ ok: true, inviteToken: null });
    }
  }

  // Sandbox
  const db = getSandboxDb();
  const grp = db.groups.find((g) => g.id === groupId);
  const membership = db.group_members.find(
    (m) => m.group_id === groupId && m.user_id === auth.user.id
  );
  if (!grp || !membership) {
    return res.status(404).json({ error: 'Group not found' });
  }

  if (payload.action === 'leave') {
    db.group_members = db.group_members.filter((m) => m.id !== membership.id);
    if (membership.role === 'owner') {
      const next = db.group_members.find((m) => m.group_id === groupId);
      if (!next) {
        db.groups = db.groups.filter((g) => g.id !== groupId);
        db.group_messages = db.group_messages.filter((m) => m.group_id !== groupId);
      } else {
        next.role = 'owner';
        grp.owner_id = next.user_id;
      }
    }
    return res.status(200).json({ ok: true, left: true });
  }

  if (membership.role !== 'owner' && membership.role !== 'admin') {
    return res.status(403).json({ error: 'Only group admins can modify group settings' });
  }

  if (payload.action === 'update_info') {
    if (payload.username !== undefined && payload.username !== grp.username) {
      if (RESERVED_USERNAMES.has(payload.username)) {
        return res.status(409).json({ error: `Username @${payload.username} is reserved` });
      }
      const conflict =
        db.users.some((u) => u.username === payload.username) ||
        db.groups.some((g) => g.id !== groupId && g.username === payload.username);
      if (conflict) {
        return res.status(409).json({ error: `@${payload.username} is already taken` });
      }
      grp.username = payload.username;
    }
    if (payload.name !== undefined) grp.name = payload.name;
    if (payload.bio !== undefined) grp.bio = payload.bio;
    if (payload.avatarUrl !== undefined) grp.avatar_url = payload.avatarUrl;
    if (payload.disappearingSeconds !== undefined) {
      grp.disappearing_seconds = payload.disappearingSeconds;
    }
    return res.status(200).json({
      ok: true,
      group: {
        id: grp.id,
        username: grp.username,
        name: grp.name,
        bio: grp.bio,
        avatarUrl: grp.avatar_url,
        disappearingSeconds: grp.disappearing_seconds,
      },
    });
  }

  if (payload.action === 'add_members') {
    const addedMembers = [];
    for (const m of payload.members) {
      const u = db.users.find((x) => x.id === m.userId && !x.is_banned);
      if (!u) continue;
      const exists = db.group_members.some(
        (gm) => gm.group_id === groupId && gm.user_id === u.id
      );
      if (!exists) {
        db.group_members.push({
          id: crypto.randomUUID(),
          group_id: groupId,
          user_id: u.id,
          role: 'member',
          encrypted_group_key: m.encryptedGroupKey,
          key_sender_id: auth.user.id,
          joined_at: new Date().toISOString(),
        });
        addedMembers.push({
          id: u.id,
          username: u.username,
          displayName: u.display_name,
          bio: u.bio,
          avatarUrl: u.avatar_url,
          isVerified: u.username === 'blaze' || u.role === 'SUPER_ADMIN',
          identityPublicKey: u.identity_public_key,
          signingPublicKey: u.signing_public_key,
          lastSeenAt: u.last_seen_at,
          groupRole: 'member' as const,
        });
      }
    }
    return res.status(200).json({ ok: true, addedMembers });
  }

  if (payload.action === 'remove_member') {
    if (payload.userId === grp.owner_id) {
      return res.status(403).json({ error: 'Cannot remove the group owner' });
    }
    if (membership.role !== 'owner') {
      const targetMem = db.group_members.find(
        (gm) => gm.group_id === groupId && gm.user_id === payload.userId
      );
      if (targetMem?.role === 'admin') {
        return res.status(403).json({ error: 'Only the group owner can remove an admin' });
      }
    }
    db.group_members = db.group_members.filter(
      (gm) => !(gm.group_id === groupId && gm.user_id === payload.userId)
    );
    return res.status(200).json({ ok: true, removedUserId: payload.userId });
  }

  if (payload.action === 'set_role') {
    if (membership.role !== 'owner') {
      return res.status(403).json({ error: 'Only the group owner can manage admin roles' });
    }
    if (payload.userId === grp.owner_id) {
      return res.status(400).json({ error: 'Cannot change the owner role' });
    }
    const targetMem = db.group_members.find(
      (gm) => gm.group_id === groupId && gm.user_id === payload.userId
    );
    if (!targetMem) return res.status(404).json({ error: 'Member not found' });
    targetMem.role = payload.role;
    return res.status(200).json({ ok: true, userId: payload.userId, role: payload.role });
  }

  if (payload.action === 'generate_invite') {
    const inviteToken = crypto.randomBytes(16).toString('hex');
    grp.invite_token = inviteToken;
    return res.status(200).json({ ok: true, inviteToken });
  }

  if (payload.action === 'revoke_invite') {
    grp.invite_token = null;
    return res.status(200).json({ ok: true, inviteToken: null });
  }

  return res.status(400).json({ error: 'Unsupported action' });
}
