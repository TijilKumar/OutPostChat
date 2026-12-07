import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { purgeExpiredData } from '../../_lib/retention.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const createConvSchema = z
  .object({
    peerUsername: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (req.method === 'GET') {
    if (isSupabaseConfigured()) {
      void purgeExpiredData().catch(() => {});
      const sb = getSupabaseAdmin();
      const nowIso = new Date().toISOString();
      const { data: convs, error } = await sb
        .from('conversations')
        .select('*')
        .or(`participant_a.eq.${auth.user.id},participant_b.eq.${auth.user.id}`)
        .order('last_message_at', { ascending: false });

      if (error) return res.status(500).json({ error: 'Failed to load conversations' });
      if (!convs || convs.length === 0) return res.status(200).json({ conversations: [] });

      const peerIds = convs.map((c) =>
        c.participant_a === auth.user.id ? c.participant_b : c.participant_a
      );
      const convIds = convs.map((c) => c.id);

      const [{ data: peers }, { data: recentMsgs }, { data: unreadRows }] = await Promise.all([
        sb
          .from('users')
          .select('id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, last_seen_at')
          .in('id', peerIds),
        sb
          .from('messages')
          .select('*')
          .in('conversation_id', convIds)
          .gt('expires_at', nowIso)
          .not('deleted_for_users', 'cs', `{${auth.user.id}}`)
          .order('created_at', { ascending: false })
          .limit(500),
        sb
          .from('messages')
          .select('conversation_id')
          .in('conversation_id', convIds)
          .neq('sender_id', auth.user.id)
          .neq('status', 'read')
          .gt('expires_at', nowIso)
          .not('deleted_for_users', 'cs', `{${auth.user.id}}`),
      ]);

      const peerMap = new Map((peers ?? []).map((p) => [p.id, p]));
      const lastMsgByConv = new Map<string, (typeof recentMsgs extends Array<infer T> | null ? T : never)>();
      for (const m of recentMsgs ?? []) {
        if (!lastMsgByConv.has(m.conversation_id)) {
          lastMsgByConv.set(m.conversation_id, m);
        }
      }

      // Only query individual fallback if some conversation's latest message fell outside the top-500 slice
      const missingConvIds =
        (recentMsgs?.length ?? 0) >= 500
          ? convIds.filter((id) => !lastMsgByConv.has(id))
          : [];
      if (missingConvIds.length > 0) {
        const missingResults = await Promise.all(
          missingConvIds.map((id) =>
            sb
              .from('messages')
              .select('*')
              .eq('conversation_id', id)
              .gt('expires_at', nowIso)
              .not('deleted_for_users', 'cs', `{${auth.user.id}}`)
              .order('created_at', { ascending: false })
              .limit(1)
          )
        );
        for (const r of missingResults) {
          const lm = r.data?.[0];
          if (lm) lastMsgByConv.set(lm.conversation_id, lm);
        }
      }

      const unreadByConv = new Map<string, number>();
      for (const row of unreadRows ?? []) {
        unreadByConv.set(row.conversation_id, (unreadByConv.get(row.conversation_id) ?? 0) + 1);
      }

      const results = convs.map((c) => {
        const peerId = c.participant_a === auth.user.id ? c.participant_b : c.participant_a;
        const peer = peerMap.get(peerId);
        if (!peer) return null;

        const lm = lastMsgByConv.get(c.id) ?? null;
        return {
          id: c.id,
          peer: {
            id: peer.id,
            username: peer.username,
            displayName: peer.display_name,
            bio: peer.bio,
            avatarUrl: peer.avatar_url,
            isVerified: peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
            identityPublicKey: peer.identity_public_key,
            signingPublicKey: peer.signing_public_key,
            lastSeenAt: peer.last_seen_at,
          },
          disappearingSeconds: c.disappearing_seconds,
          lastMessageAt: c.last_message_at,
          unreadCount: unreadByConv.get(c.id) ?? 0,
          lastMessage: lm
            ? {
                id: lm.id,
                conversationId: lm.conversation_id,
                senderId: lm.sender_id,
                clientMsgId: lm.client_msg_id,
                ciphertext: lm.ciphertext,
                iv: lm.iv,
                aad: lm.aad,
                signature: lm.signature,
                mediaStoragePath: lm.media_storage_path,
                mediaSizeBytes: Number(lm.media_size_bytes ?? 0),
                isEdited: lm.is_edited,
                editedAt: lm.edited_at,
                status: lm.status,
                reactions: lm.reactions ?? {},
                expiresAt: lm.expires_at,
                createdAt: lm.created_at,
              }
            : null,
        };
      });

      return res.status(200).json({ conversations: results.filter(Boolean) });
    }

    // Sandbox
    const db = getSandboxDb();
    const nowMs = Date.now();
    db.messages = db.messages.filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > nowMs);

    const convs = db.conversations
      .filter((c) => c.participant_a === auth.user.id || c.participant_b === auth.user.id)
      .sort((a, b) => b.last_message_at.localeCompare(a.last_message_at));

    const results = convs
      .map((c) => {
        const peerId = c.participant_a === auth.user.id ? c.participant_b : c.participant_a;
        const peer = db.users.find((u) => u.id === peerId);
        if (!peer) return null;
        const visibleMsgs = db.messages.filter(
          (m) => m.conversation_id === c.id && !m.deleted_for_users.includes(auth.user.id)
        );
        const lm = visibleMsgs[visibleMsgs.length - 1] ?? null;
        const unreadCount = visibleMsgs.filter(
          (m) => m.sender_id !== auth.user.id && m.status !== 'read'
        ).length;
        return {
          id: c.id,
          peer: {
            id: peer.id,
            username: peer.username,
            displayName: peer.display_name,
            bio: peer.bio,
            avatarUrl: peer.avatar_url,
            isVerified: peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
            identityPublicKey: peer.identity_public_key,
            signingPublicKey: peer.signing_public_key,
            lastSeenAt: peer.last_seen_at,
          },
          disappearingSeconds: c.disappearing_seconds,
          lastMessageAt: c.last_message_at,
          unreadCount,
          lastMessage: lm
            ? {
                id: lm.id,
                conversationId: lm.conversation_id,
                senderId: lm.sender_id,
                clientMsgId: lm.client_msg_id,
                ciphertext: lm.ciphertext,
                iv: lm.iv,
                aad: lm.aad,
                signature: lm.signature,
                mediaStoragePath: lm.media_storage_path,
                mediaSizeBytes: lm.media_size_bytes,
                isEdited: lm.is_edited,
                editedAt: lm.edited_at,
                status: lm.status,
                reactions: lm.reactions,
                expiresAt: lm.expires_at,
                createdAt: lm.created_at,
              }
            : null,
        };
      })
      .filter(Boolean);

    return res.status(200).json({ conversations: results });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    const parsed = createConvSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid username' });
    }
    if (parsed.data.peerUsername === auth.user.username) {
      return res.status(400).json({ error: 'Cannot open conversation with yourself' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: peer } = await sb
        .from('users')
        .select('id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, last_seen_at, is_banned')
        .eq('username', parsed.data.peerUsername)
        .maybeSingle();

      if (!peer || peer.is_banned) {
        return res.status(404).json({ error: 'User not found' });
      }

      const [participantA, participantB] =
        auth.user.id < peer.id ? [auth.user.id, peer.id] : [peer.id, auth.user.id];

      const { data: existing } = await sb
        .from('conversations')
        .select('*')
        .eq('participant_a', participantA)
        .eq('participant_b', participantB)
        .maybeSingle();

      const conv =
        existing ??
        (
          await sb
            .from('conversations')
            .insert({
              participant_a: participantA,
              participant_b: participantB,
            })
            .select('*')
            .single()
        ).data;

      if (!conv) return res.status(500).json({ error: 'Failed to create conversation' });

      return res.status(200).json({
        conversation: {
          id: conv.id,
          peer: {
            id: peer.id,
            username: peer.username,
            displayName: peer.display_name,
            bio: peer.bio,
            avatarUrl: peer.avatar_url,
            isVerified: peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
            identityPublicKey: peer.identity_public_key,
            signingPublicKey: peer.signing_public_key,
            lastSeenAt: peer.last_seen_at,
          },
          disappearingSeconds: conv.disappearing_seconds,
          lastMessageAt: conv.last_message_at,
          unreadCount: 0,
          lastMessage: null,
        },
      });
    }

    // Sandbox
    const db = getSandboxDb();
    const peer = db.users.find((u) => u.username === parsed.data.peerUsername && !u.is_banned);
    if (!peer) return res.status(404).json({ error: 'User not found' });

    const [participantA, participantB] =
      auth.user.id < peer.id ? [auth.user.id, peer.id] : [peer.id, auth.user.id];

    let conv = db.conversations.find(
      (c) => c.participant_a === participantA && c.participant_b === participantB
    );
    if (!conv) {
      const now = new Date().toISOString();
      conv = {
        id: crypto.randomUUID(),
        participant_a: participantA,
        participant_b: participantB,
        disappearing_seconds: 0,
        last_message_at: now,
        created_at: now,
      };
      db.conversations.push(conv);
    }

    return res.status(200).json({
      conversation: {
        id: conv.id,
        peer: {
          id: peer.id,
          username: peer.username,
          displayName: peer.display_name,
          bio: peer.bio,
          avatarUrl: peer.avatar_url,
          isVerified: peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
          identityPublicKey: peer.identity_public_key,
          signingPublicKey: peer.signing_public_key,
          lastSeenAt: peer.last_seen_at,
        },
        disappearingSeconds: conv.disappearing_seconds,
        lastMessageAt: conv.last_message_at,
        unreadCount: 0,
        lastMessage: null,
      },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
