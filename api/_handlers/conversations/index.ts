import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { purgeExpiredData } from '../../_lib/retention.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';
import { checkPairBlockedSandbox, checkPairBlockedSupabase } from '../users/block.js';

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
      const [convRes, myGroupRes] = await Promise.all([
        sb
          .from('conversations')
          .select('*')
          .or(`participant_a.eq.${auth.user.id},participant_b.eq.${auth.user.id}`)
          .order('last_message_at', { ascending: false }),
        sb
          .from('group_members')
          .select('group_id, role, encrypted_group_key, key_sender_id')
          .eq('user_id', auth.user.id),
      ]);

      const { data: convs, error } = convRes;
      if (error) return res.status(500).json({ error: 'Failed to load conversations' });
      const myGroupMemberships = myGroupRes.error ? [] : myGroupRes.data ?? [];

      const safeConvs = convs ?? [];
      if (safeConvs.length === 0 && myGroupMemberships.length === 0) {
        return res.status(200).json({ conversations: [] });
      }

      const peerIds = safeConvs.map((c) =>
        c.participant_a === auth.user.id ? c.participant_b : c.participant_a
      );
      const convIds = safeConvs.map((c) => c.id);

      const [{ data: peers }, { data: recentMsgs }, { data: unreadRows }] =
        safeConvs.length > 0
          ? await Promise.all([
              sb
                .from('users')
                .select('*')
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
            ])
          : [{ data: [] }, { data: [] }, { data: [] }];

      const peerMap = new Map((peers ?? []).map((p) => [p.id, p]));
      interface DirectMsgRow {
        id: string;
        conversation_id: string;
        sender_id: string;
        client_msg_id: string;
        ciphertext: string;
        iv: string;
        aad: string;
        signature: string;
        media_storage_path: string | null;
        media_size_bytes: number | null;
        is_edited: boolean;
        edited_at: string | null;
        status: string;
        reactions: Record<string, string> | null;
        expires_at: string | null;
        created_at: string;
      }
      const lastMsgByConv = new Map<string, DirectMsgRow>();
      for (const m of (recentMsgs ?? []) as Array<DirectMsgRow & { scheduled_for?: string | null }>) {
        if (m.scheduled_for && new Date(m.scheduled_for).getTime() > Date.now()) continue;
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
          const lm = (r.data?.[0] ?? null) as DirectMsgRow | null;
          if (lm) lastMsgByConv.set(lm.conversation_id, lm);
        }
      }

      const unreadByConv = new Map<string, number>();
      for (const row of unreadRows ?? []) {
        unreadByConv.set(row.conversation_id, (unreadByConv.get(row.conversation_id) ?? 0) + 1);
      }

      const blockedByMeSet = new Set<string>();
      const blockedMeSet = new Set<string>();
      if (safeConvs.length > 0) {
        try {
          const { data: blkRows } = await sb
            .from('blocked_users')
            .select('blocker_id, blocked_id')
            .or(`blocker_id.eq.${auth.user.id},blocked_id.eq.${auth.user.id}`);
          for (const b of blkRows ?? []) {
            if (b.blocker_id === auth.user.id) blockedByMeSet.add(b.blocked_id);
            if (b.blocked_id === auth.user.id) blockedMeSet.add(b.blocker_id);
          }
        } catch {
          // blocked_users table may not be migrated yet
        }
      }

      const results = safeConvs.map((c) => {
        const peerId = c.participant_a === auth.user.id ? c.participant_b : c.participant_a;
        const peer = peerMap.get(peerId);
        if (!peer) return null;

        const lm = lastMsgByConv.get(c.id) ?? null;
        return {
          id: c.id,
          isBlockedByMe: blockedByMeSet.has(peerId),
          hasBlockedMe: blockedMeSet.has(peerId),
          peer: {
            id: peer.id,
            username: peer.username,
            displayName: peer.display_name,
            bio: peer.bio,
            avatarUrl: peer.avatar_url,
            isVerified:
              Boolean((peer as { is_verified?: boolean }).is_verified) ||
              peer.username === 'blaze' ||
              peer.role === 'SUPER_ADMIN',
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

      const directList = results.filter(Boolean);

      // Load E2EE Group Conversations (isolated so unmigrated group tables never block direct chats)
      const groupList: Array<Record<string, unknown>> = [];
      if (myGroupMemberships.length > 0) {
        try {
          const myGroupIds = myGroupMemberships.map((gm) => gm.group_id);
          const [{ data: groupRows }, { data: allGroupMembers }, { data: recentGroupMsgs }] =
            await Promise.all([
              sb
                .from('groups')
                .select('*')
                .in('id', myGroupIds)
                .order('last_message_at', { ascending: false }),
              sb
                .from('group_members')
                .select('group_id, user_id, role')
                .in('group_id', myGroupIds),
              sb
                .from('group_messages')
                .select('*')
                .in('group_id', myGroupIds)
                .gt('expires_at', nowIso)
                .not('deleted_for_users', 'cs', `{${auth.user.id}}`)
                .order('created_at', { ascending: false })
                .limit(200),
            ]);

          const allMemberUserIds = Array.from(
            new Set((allGroupMembers ?? []).map((m) => m.user_id))
          );
          const { data: memberUsers } =
            allMemberUserIds.length > 0
              ? await sb
                  .from('users')
                  .select('*')
                  .in('id', allMemberUserIds)
              : { data: [] };
          const memberUserMap = new Map((memberUsers ?? []).map((u) => [u.id, u]));
          const myMemMap = new Map(myGroupMemberships.map((m) => [m.group_id, m]));
          const lastGroupMsgMap = new Map<string, NonNullable<typeof recentGroupMsgs>[number]>();
          for (const gm of recentGroupMsgs ?? []) {
            const sf = (gm as { scheduled_for?: string | null }).scheduled_for;
            if (sf && new Date(sf).getTime() > Date.now()) continue;
            if (!lastGroupMsgMap.has(gm.group_id)) {
              lastGroupMsgMap.set(gm.group_id, gm);
            }
          }

          for (const g of groupRows ?? []) {
            const myMem = myMemMap.get(g.id);
            if (!myMem) continue;
            const grpMembers = (allGroupMembers ?? [])
              .filter((m) => m.group_id === g.id)
              .map((m) => {
                const u = memberUserMap.get(m.user_id);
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
                  groupRole: m.role,
                };
              })
              .filter(Boolean);

            const lm = lastGroupMsgMap.get(g.id) ?? null;
            groupList.push({
              id: g.id,
              isGroup: true,
              groupRole: myMem.role,
              inviteToken:
                myMem.role === 'owner' || myMem.role === 'admin'
                  ? (g as { invite_token?: string | null }).invite_token ?? null
                  : null,
              encryptedGroupKey: myMem.encrypted_group_key,
              keySenderId: myMem.key_sender_id,
              memberCount: grpMembers.length,
              members: grpMembers,
              peer: {
                id: g.id,
                username: g.username,
                displayName: g.name,
                bio: g.bio,
                avatarUrl: g.avatar_url,
                isVerified: Boolean((g as { is_verified?: boolean }).is_verified),
                identityPublicKey: '',
                signingPublicKey: '',
                lastSeenAt: g.last_message_at,
              },
              disappearingSeconds: g.disappearing_seconds,
              lastMessageAt: g.last_message_at,
              unreadCount: 0,
              lastMessage: lm
                ? {
                    id: lm.id,
                    conversationId: lm.group_id,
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
                    status: 'delivered',
                    reactions: lm.reactions ?? {},
                    expiresAt: lm.expires_at,
                    createdAt: lm.created_at,
                  }
                : null,
            });
          }
        } catch (grpErr) {
          console.warn('[conversations] group load skipped:', grpErr);
        }
      }

      const combined = [...directList, ...groupList].sort((a, b) =>
        String((b as { lastMessageAt: string }).lastMessageAt).localeCompare(
          String((a as { lastMessageAt: string }).lastMessageAt)
        )
      );

      return res.status(200).json({ conversations: combined });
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
          (m) =>
            m.conversation_id === c.id &&
            !m.deleted_for_users.includes(auth.user.id) &&
            (!m.scheduled_for || new Date(m.scheduled_for).getTime() <= nowMs)
        );
        const lm = visibleMsgs[visibleMsgs.length - 1] ?? null;
        const unreadCount = visibleMsgs.filter(
          (m) => m.sender_id !== auth.user.id && m.status !== 'read'
        ).length;
        const blk = checkPairBlockedSandbox(auth.user.id, peerId);
        return {
          id: c.id,
          isBlockedByMe: blk.blockedByMe,
          hasBlockedMe: blk.blockedMe,
          peer: {
            id: peer.id,
            username: peer.username,
            displayName: peer.display_name,
            bio: peer.bio,
            avatarUrl: peer.avatar_url,
            isVerified: Boolean(peer.is_verified) || peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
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

    const sandboxGroups = db.group_members
      .filter((gm) => gm.user_id === auth.user.id)
      .map((myMem) => {
        const g = db.groups.find((x) => x.id === myMem.group_id);
        if (!g) return null;
        const grpMembers = db.group_members
          .filter((m) => m.group_id === g.id)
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
        const visibleGMsgs = db.group_messages.filter(
          (m) =>
            m.group_id === g.id &&
            !m.deleted_for_users.includes(auth.user.id) &&
            (!m.scheduled_for || new Date(m.scheduled_for).getTime() <= nowMs) &&
            (!m.expires_at || new Date(m.expires_at).getTime() > nowMs)
        );
        const lm = visibleGMsgs[visibleGMsgs.length - 1] ?? null;
        return {
          id: g.id,
          isGroup: true,
          groupRole: myMem.role,
          inviteToken:
            myMem.role === 'owner' || myMem.role === 'admin' ? g.invite_token ?? null : null,
          encryptedGroupKey: myMem.encrypted_group_key,
          keySenderId: myMem.key_sender_id,
          memberCount: grpMembers.length,
          members: grpMembers,
          peer: {
            id: g.id,
            username: g.username,
            displayName: g.name,
            bio: g.bio,
            avatarUrl: g.avatar_url,
            isVerified: Boolean(g.is_verified),
            identityPublicKey: '',
            signingPublicKey: '',
            lastSeenAt: g.last_message_at,
          },
          disappearingSeconds: g.disappearing_seconds,
          lastMessageAt: g.last_message_at,
          unreadCount: 0,
          lastMessage: lm
            ? {
                id: lm.id,
                conversationId: lm.group_id,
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
                status: 'delivered' as const,
                reactions: lm.reactions,
                expiresAt: lm.expires_at,
                createdAt: lm.created_at,
              }
            : null,
        };
      })
      .filter(Boolean);

    const combinedSandbox = [...results, ...sandboxGroups].sort((a, b) =>
      String((b as { lastMessageAt: string }).lastMessageAt).localeCompare(
        String((a as { lastMessageAt: string }).lastMessageAt)
      )
    );

    return res.status(200).json({ conversations: combinedSandbox });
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
        .select('*')
        .eq('username', parsed.data.peerUsername)
        .maybeSingle();

      if (!peer || peer.is_banned) {
        return res.status(404).json({ error: 'User not found' });
      }
      const { blockedByMe, blockedMe } = await checkPairBlockedSupabase(sb, auth.user.id, peer.id);
      if (blockedByMe || blockedMe) {
        return res.status(403).json({
          error: blockedByMe
            ? 'You blocked this user. Unblock them first to start a chat.'
            : 'This user is not accepting messages.',
        });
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
            isVerified:
              Boolean((peer as { is_verified?: boolean }).is_verified) ||
              peer.username === 'blaze' ||
              peer.role === 'SUPER_ADMIN',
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
    const { blockedByMe, blockedMe } = checkPairBlockedSandbox(auth.user.id, peer.id);
    if (blockedByMe || blockedMe) {
      return res.status(403).json({
        error: blockedByMe
          ? 'You blocked this user. Unblock them first to start a chat.'
          : 'This user is not accepting messages.',
      });
    }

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
          isVerified: Boolean(peer.is_verified) || peer.username === 'blaze' || peer.role === 'SUPER_ADMIN',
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
