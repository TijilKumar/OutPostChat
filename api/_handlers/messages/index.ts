import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit, releasePendingUploadQuota } from '../../_lib/ratelimit.js';
import { sendPrivacySafePush } from '../../_lib/push.js';
import { computeMessageExpiry, purgeExpiredData } from '../../_lib/retention.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';
import { checkPairBlockedSandbox, checkPairBlockedSupabase } from '../users/block.js';

const sendMessageSchema = z
  .object({
    conversationId: z.string().uuid(),
    clientMsgId: z.string().min(8).max(80),
    ciphertext: z.string().min(4).max(200_000),
    iv: z.string().min(12).max(64),
    aad: z.string().min(8).max(200),
    signature: z.string().min(40).max(200),
    mediaStoragePath: z.string().max(300).nullable().optional(),
    mediaSizeBytes: z.number().int().min(0).max(26_214_400).optional(),
    silent: z.boolean().nullable().optional(),
    scheduledFor: z.string().datetime().nullable().optional(),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (req.method === 'GET') {
    const conversationId = String(req.query.conversationId ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(conversationId)) {
      return res.status(400).json({ error: 'Invalid conversationId' });
    }

    if (isSupabaseConfigured()) {
      void purgeExpiredData().catch(() => {});
      const sb = getSupabaseAdmin();
      const nowIso = new Date().toISOString();
      const { data: conv } = await sb
        .from('conversations')
        .select('id, participant_a, participant_b')
        .eq('id', conversationId)
        .maybeSingle();

      // Strict IDOR protection: requester MUST be a participant or group member
      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        const { data: member } = await sb
          .from('group_members')
          .select('id')
          .eq('group_id', conversationId)
          .eq('user_id', auth.user.id)
          .maybeSingle();

        if (!member) {
          return res.status(404).json({ error: 'Conversation not found' });
        }

        void sb
          .from('group_messages')
          .delete()
          .eq('group_id', conversationId)
          .lt('expires_at', nowIso);

        const { data: gRows, error: gErr } = await sb
          .from('group_messages')
          .select('*')
          .eq('group_id', conversationId)
          .gt('expires_at', nowIso)
          .not('deleted_for_users', 'cs', `{${auth.user.id}}`)
          .order('created_at', { ascending: true })
          .limit(200);

        if (gErr) return res.status(500).json({ error: 'Failed to fetch group messages' });
        const dueIds: string[] = [];
        const visibleGroups = (gRows ?? []).filter((m) => {
          const sf = (m as { scheduled_for?: string | null }).scheduled_for;
          if (!sf) return true;
          if (new Date(sf).getTime() <= Date.now()) {
            dueIds.push(m.id);
            return true;
          }
          return m.sender_id === auth.user.id;
        });
        if (dueIds.length > 0) {
          void sb.from('group_messages').update({ scheduled_for: null }).in('id', dueIds);
          void sb.from('groups').update({ last_message_at: nowIso }).eq('id', conversationId);
        }
        return res.status(200).json({
          messages: visibleGroups.map((m) => ({
            id: m.id,
            conversationId: m.group_id,
            senderId: m.sender_id,
            clientMsgId: m.client_msg_id,
            ciphertext: m.ciphertext,
            iv: m.iv,
            aad: m.aad,
            signature: m.signature,
            mediaStoragePath: m.media_storage_path,
            mediaSizeBytes: Number(m.media_size_bytes ?? 0),
            isEdited: m.is_edited,
            editedAt: m.edited_at,
            isSilent: Boolean((m as { is_silent?: boolean }).is_silent),
            scheduledFor:
              dueIds.includes(m.id) ? null : ((m as { scheduled_for?: string | null }).scheduled_for ?? null),
            status: 'delivered',
            reactions: m.reactions ?? {},
            expiresAt: m.expires_at,
            createdAt: m.created_at,
          })),
        });
      }

      // Purge expired disappearing messages in background while filtering on SELECT
      void sb
        .from('messages')
        .delete()
        .eq('conversation_id', conversationId)
        .lt('expires_at', nowIso);

      const { data: rows, error } = await sb
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .gt('expires_at', nowIso)
        .not('deleted_for_users', 'cs', `{${auth.user.id}}`)
        .order('created_at', { ascending: true })
        .limit(200);

      if (error) return res.status(500).json({ error: 'Failed to fetch messages' });

      const dueDmIds: string[] = [];
      const visibleRows = (rows ?? []).filter((m) => {
        const sf = (m as { scheduled_for?: string | null }).scheduled_for;
        if (!sf) return true;
        if (new Date(sf).getTime() <= Date.now()) {
          dueDmIds.push(m.id);
          return true;
        }
        return m.sender_id === auth.user.id;
      });
      if (dueDmIds.length > 0) {
        void sb.from('messages').update({ scheduled_for: null }).in('id', dueDmIds);
        void sb.from('conversations').update({ last_message_at: nowIso }).eq('id', conversationId);
      }

      return res.status(200).json({
        messages: visibleRows.map((m) => ({
          id: m.id,
          conversationId: m.conversation_id,
          senderId: m.sender_id,
          clientMsgId: m.client_msg_id,
          ciphertext: m.ciphertext,
          iv: m.iv,
          aad: m.aad,
          signature: m.signature,
          mediaStoragePath: m.media_storage_path,
          mediaSizeBytes: Number(m.media_size_bytes ?? 0),
          isEdited: m.is_edited,
          editedAt: m.edited_at,
          isSilent: Boolean((m as { is_silent?: boolean }).is_silent),
          scheduledFor:
            dueDmIds.includes(m.id) ? null : ((m as { scheduled_for?: string | null }).scheduled_for ?? null),
          status: m.status,
          reactions: m.reactions ?? {},
          expiresAt: m.expires_at,
          createdAt: m.created_at,
        })),
      });
    }

    // Sandbox
    const db = getSandboxDb();
    const conv = db.conversations.find((c) => c.id === conversationId);
    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      const isGrpMember = db.group_members.some(
        (gm) => gm.group_id === conversationId && gm.user_id === auth.user.id
      );
      if (!isGrpMember) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      const nowMs = Date.now();
      db.group_messages = db.group_messages.filter(
        (m) => !m.expires_at || new Date(m.expires_at).getTime() > nowMs
      );
      const gMsgs = db.group_messages
        .filter((m) => {
          if (m.group_id !== conversationId || m.deleted_for_users.includes(auth.user.id)) {
            return false;
          }
          if (m.scheduled_for && new Date(m.scheduled_for).getTime() <= nowMs) {
            m.scheduled_for = null;
          }
          return !m.scheduled_for || m.sender_id === auth.user.id;
        })
        .map((m) => ({
          id: m.id,
          conversationId: m.group_id,
          senderId: m.sender_id,
          clientMsgId: m.client_msg_id,
          ciphertext: m.ciphertext,
          iv: m.iv,
          aad: m.aad,
          signature: m.signature,
          mediaStoragePath: m.media_storage_path,
          mediaSizeBytes: m.media_size_bytes,
          isEdited: m.is_edited,
          editedAt: m.edited_at,
          isSilent: Boolean(m.is_silent),
          scheduledFor: m.scheduled_for ?? null,
          status: 'delivered' as const,
          reactions: m.reactions,
          expiresAt: m.expires_at,
          createdAt: m.created_at,
        }));
      return res.status(200).json({ messages: gMsgs });
    }
    const nowMs = Date.now();
    db.messages = db.messages.filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > nowMs);

    const msgs = db.messages
      .filter((m) => {
        if (m.conversation_id !== conversationId || m.deleted_for_users.includes(auth.user.id)) {
          return false;
        }
        if (m.scheduled_for && new Date(m.scheduled_for).getTime() <= nowMs) {
          m.scheduled_for = null;
        }
        return !m.scheduled_for || m.sender_id === auth.user.id;
      })
      .map((m) => ({
        id: m.id,
        conversationId: m.conversation_id,
        senderId: m.sender_id,
        clientMsgId: m.client_msg_id,
        ciphertext: m.ciphertext,
        iv: m.iv,
        aad: m.aad,
        signature: m.signature,
        mediaStoragePath: m.media_storage_path,
        mediaSizeBytes: m.media_size_bytes,
        isEdited: m.is_edited,
        editedAt: m.edited_at,
        isSilent: Boolean(m.is_silent),
        scheduledFor: m.scheduled_for ?? null,
        status: m.status,
        reactions: m.reactions,
        expiresAt: m.expires_at,
        createdAt: m.created_at,
      }));

    return res.status(200).json({ messages: msgs });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }

    const rl = await checkRateLimit('message', auth.user.id);
    if (!rl.success) {
      return res.status(429).json({ error: 'Message rate limit reached. Slow down slightly.' });
    }

    const parsed = sendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid message payload' });
    }

    const body = parsed.data;
    const expectedAad = `${body.conversationId}:${auth.user.id}:${body.clientMsgId}`;
    if (body.aad !== expectedAad) {
      return res.status(400).json({ error: 'Invalid AAD binding' });
    }
    if (body.mediaStoragePath) {
      if (
        !/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.enc$/i.test(body.mediaStoragePath) ||
        !body.mediaStoragePath.startsWith(`${body.conversationId}/${auth.user.id}/`)
      ) {
        return res.status(403).json({ error: 'Invalid media path ownership or scope' });
      }
    }
    if (auth.user.storageBytesUsed + (body.mediaSizeBytes ?? 0) > 250 * 1024 * 1024) {
      return res.status(413).json({ error: 'Storage quota exceeded' });
    }

    const msgId = crypto.randomUUID();
    const now = new Date();
    const isSilent = Boolean(body.silent);
    let scheduledForIso: string | null = null;
    if (body.scheduledFor) {
      const targetMs = new Date(body.scheduledFor).getTime();
      const maxScheduleMs = now.getTime() + 7 * 24 * 60 * 60 * 1000;
      if (Number.isNaN(targetMs) || targetMs > maxScheduleMs) {
        return res.status(400).json({ error: 'Scheduled time must be within the next 7 days' });
      }
      if (targetMs > now.getTime() + 5_000) {
        scheduledForIso = new Date(targetMs).toISOString();
      }
    }
    const expiryAnchor = scheduledForIso ? new Date(scheduledForIso) : now;
    let mediaBytes = 0;

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      if (body.mediaStoragePath) {
        const parts = body.mediaStoragePath.split('/');
        const folder = `${parts[0]}/${parts[1]}`;
        const fileName = parts[2];
        const { data: listed, error: listErr } = await sb.storage
          .from('encrypted-media')
          .list(folder, { search: fileName });
        const matched = !listErr ? (listed ?? []).find((f) => f.name === fileName) : undefined;
        if (!matched) {
          return res.status(400).json({ error: 'Uploaded encrypted media not found in storage' });
        }
        const rawMetaSize = (matched.metadata as { size?: number } | null)?.size;
        mediaBytes = Math.max(1, Number(rawMetaSize ?? body.mediaSizeBytes ?? 1));
        if (mediaBytes > 26_214_400) {
          await sb.storage.from('encrypted-media').remove([body.mediaStoragePath]);
          await releasePendingUploadQuota(auth.user.id, body.mediaStoragePath);
          return res.status(413).json({ error: 'Uploaded media exceeds 25 MiB limit' });
        }
        if (auth.user.storageBytesUsed + mediaBytes > 250 * 1024 * 1024) {
          return res.status(413).json({ error: 'Storage quota exceeded' });
        }
        await releasePendingUploadQuota(auth.user.id, body.mediaStoragePath);
      }

      const { data: conv } = await sb
        .from('conversations')
        .select('id, participant_a, participant_b, disappearing_seconds')
        .eq('id', body.conversationId)
        .maybeSingle();

      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        const [{ data: member }, { data: grp }] = await Promise.all([
          sb
            .from('group_members')
            .select('id')
            .eq('group_id', body.conversationId)
            .eq('user_id', auth.user.id)
            .maybeSingle(),
          sb
            .from('groups')
            .select('id, name, disappearing_seconds')
            .eq('id', body.conversationId)
            .maybeSingle(),
        ]);

        if (!member || !grp) {
          return res.status(404).json({ error: 'Conversation not found' });
        }

        const expiresAt = computeMessageExpiry(expiryAnchor, grp.disappearing_seconds);
        const baseGroupInsert = {
          id: msgId,
          group_id: body.conversationId,
          sender_id: auth.user.id,
          client_msg_id: body.clientMsgId,
          ciphertext: body.ciphertext,
          iv: body.iv,
          aad: body.aad,
          signature: body.signature,
          media_storage_path: body.mediaStoragePath ?? null,
          media_size_bytes: mediaBytes,
          expires_at: expiresAt,
          created_at: now.toISOString(),
        };
        let { data: gInserted, error: gErr } = await sb
          .from('group_messages')
          .insert(
            (isSilent || scheduledForIso
              ? { ...baseGroupInsert, is_silent: isSilent, scheduled_for: scheduledForIso }
              : baseGroupInsert) as never
          )
          .select('*')
          .single();

        if ((gErr || !gInserted) && (isSilent || scheduledForIso)) {
          ({ data: gInserted, error: gErr } = await sb
            .from('group_messages')
            .insert(baseGroupInsert)
            .select('*')
            .single());
        }

        if (gErr || !gInserted) {
          return res.status(500).json({ error: 'Failed to persist group message' });
        }

        const grpUpdates: Array<PromiseLike<unknown>> = [];
        if (!scheduledForIso) {
          grpUpdates.push(
            sb
              .from('groups')
              .update({ last_message_at: now.toISOString() })
              .eq('id', body.conversationId)
          );
        }
        if (mediaBytes > 0) {
          grpUpdates.push(
            sb
              .from('users')
              .update({ storage_bytes_used: auth.user.storageBytesUsed + mediaBytes })
              .eq('id', auth.user.id)
          );
        }
        if (grpUpdates.length > 0) await Promise.all(grpUpdates);

        return res.status(201).json({
          message: {
            id: gInserted.id,
            conversationId: gInserted.group_id,
            senderId: gInserted.sender_id,
            clientMsgId: gInserted.client_msg_id,
            ciphertext: gInserted.ciphertext,
            iv: gInserted.iv,
            aad: gInserted.aad,
            signature: gInserted.signature,
            mediaStoragePath: gInserted.media_storage_path,
            mediaSizeBytes: Number(gInserted.media_size_bytes ?? 0),
            isEdited: gInserted.is_edited,
            editedAt: gInserted.edited_at,
            isSilent: Boolean((gInserted as { is_silent?: boolean }).is_silent),
            scheduledFor: (gInserted as { scheduled_for?: string | null }).scheduled_for ?? null,
            status: 'delivered',
            reactions: gInserted.reactions ?? {},
            expiresAt: gInserted.expires_at,
            createdAt: gInserted.created_at,
          },
        });
      }

      const peerId = conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
      const { blockedByMe, blockedMe } = await checkPairBlockedSupabase(sb, auth.user.id, peerId);
      if (blockedByMe || blockedMe) {
        return res.status(403).json({
          error: blockedByMe
            ? 'You blocked this user. Unblock to send messages.'
            : 'You cannot send messages to this user.',
        });
      }

      const expiresAt = computeMessageExpiry(expiryAnchor, conv.disappearing_seconds);
      const baseDmInsert = {
        id: msgId,
        conversation_id: body.conversationId,
        sender_id: auth.user.id,
        client_msg_id: body.clientMsgId,
        ciphertext: body.ciphertext,
        iv: body.iv,
        aad: body.aad,
        signature: body.signature,
        media_storage_path: body.mediaStoragePath ?? null,
        media_size_bytes: mediaBytes,
        expires_at: expiresAt,
        created_at: now.toISOString(),
      };

      let { data: inserted, error } = await sb
        .from('messages')
        .insert(
          (isSilent || scheduledForIso
            ? { ...baseDmInsert, is_silent: isSilent, scheduled_for: scheduledForIso }
            : baseDmInsert) as never
        )
        .select('*')
        .single();

      if ((error || !inserted) && (isSilent || scheduledForIso)) {
        ({ data: inserted, error } = await sb
          .from('messages')
          .insert(baseDmInsert)
          .select('*')
          .single());
      }

      if (error || !inserted) {
        return res.status(500).json({ error: 'Failed to persist encrypted message' });
      }

      const postUpdates: Array<PromiseLike<unknown>> = [];
      if (!scheduledForIso) {
        postUpdates.push(
          sb
            .from('conversations')
            .update({ last_message_at: now.toISOString() })
            .eq('id', body.conversationId)
        );
      }

      if (mediaBytes > 0) {
        postUpdates.push(
          sb
            .from('users')
            .update({ storage_bytes_used: auth.user.storageBytesUsed + mediaBytes })
            .eq('id', auth.user.id)
        );
      }

      if (postUpdates.length > 0) await Promise.all(postUpdates);

      if (!scheduledForIso) {
        const recipientId =
          conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
        void sendPrivacySafePush(recipientId, {
          type: 'message',
          senderDisplayName: auth.user.displayName,
          conversationId: body.conversationId,
          silent: isSilent,
        });
      }

      return res.status(201).json({
        message: {
          id: inserted.id,
          conversationId: inserted.conversation_id,
          senderId: inserted.sender_id,
          clientMsgId: inserted.client_msg_id,
          ciphertext: inserted.ciphertext,
          iv: inserted.iv,
          aad: inserted.aad,
          signature: inserted.signature,
          mediaStoragePath: inserted.media_storage_path,
          mediaSizeBytes: Number(inserted.media_size_bytes ?? 0),
          isEdited: inserted.is_edited,
          editedAt: inserted.edited_at,
          isSilent: Boolean((inserted as { is_silent?: boolean }).is_silent),
          scheduledFor: (inserted as { scheduled_for?: string | null }).scheduled_for ?? null,
          status: inserted.status,
          reactions: inserted.reactions ?? {},
          expiresAt: inserted.expires_at,
          createdAt: inserted.created_at,
        },
      });
    }

    // Sandbox
    const db = getSandboxDb();
    if (body.mediaStoragePath) {
      const uploadedBlob = db.blobs.get(body.mediaStoragePath);
      if (!uploadedBlob) {
        return res.status(400).json({ error: 'Uploaded encrypted media not found in storage' });
      }
      mediaBytes = uploadedBlob.byteLength;
      if (mediaBytes > 26_214_400) {
        db.blobs.delete(body.mediaStoragePath);
        db.reserved_uploads.delete(body.mediaStoragePath);
        await releasePendingUploadQuota(auth.user.id, body.mediaStoragePath);
        return res.status(413).json({ error: 'Uploaded media exceeds 25 MiB limit' });
      }
      if (auth.user.storageBytesUsed + mediaBytes > 250 * 1024 * 1024) {
        return res.status(413).json({ error: 'Storage quota exceeded' });
      }
      db.reserved_uploads.delete(body.mediaStoragePath);
      await releasePendingUploadQuota(auth.user.id, body.mediaStoragePath);
    }

    const conv = db.conversations.find((c) => c.id === body.conversationId);
    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      const grp = db.groups.find((g) => g.id === body.conversationId);
      const isGrpMember = db.group_members.some(
        (gm) => gm.group_id === body.conversationId && gm.user_id === auth.user.id
      );
      if (!grp || !isGrpMember) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      const expiresAt = computeMessageExpiry(expiryAnchor, grp.disappearing_seconds);
      const gRecord = {
        id: msgId,
        group_id: body.conversationId,
        sender_id: auth.user.id,
        client_msg_id: body.clientMsgId,
        ciphertext: body.ciphertext,
        iv: body.iv,
        aad: body.aad,
        signature: body.signature,
        media_storage_path: body.mediaStoragePath ?? null,
        media_size_bytes: mediaBytes,
        is_edited: false,
        edited_at: null,
        is_silent: isSilent,
        scheduled_for: scheduledForIso,
        reactions: {},
        deleted_for_users: [],
        expires_at: expiresAt,
        created_at: now.toISOString(),
      };
      db.group_messages.push(gRecord);
      if (!scheduledForIso) grp.last_message_at = now.toISOString();
      const senderRow = db.users.find((u) => u.id === auth.user.id);
      if (senderRow && mediaBytes > 0) senderRow.storage_bytes_used += mediaBytes;
      return res.status(201).json({
        message: {
          id: gRecord.id,
          conversationId: gRecord.group_id,
          senderId: gRecord.sender_id,
          clientMsgId: gRecord.client_msg_id,
          ciphertext: gRecord.ciphertext,
          iv: gRecord.iv,
          aad: gRecord.aad,
          signature: gRecord.signature,
          mediaStoragePath: gRecord.media_storage_path,
          mediaSizeBytes: gRecord.media_size_bytes,
          isEdited: gRecord.is_edited,
          editedAt: gRecord.edited_at,
          isSilent: gRecord.is_silent,
          scheduledFor: gRecord.scheduled_for,
          status: 'delivered' as const,
          reactions: gRecord.reactions,
          expiresAt: gRecord.expires_at,
          createdAt: gRecord.created_at,
        },
      });
    }
    const peerId = conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
    const { blockedByMe, blockedMe } = checkPairBlockedSandbox(auth.user.id, peerId);
    if (blockedByMe || blockedMe) {
      return res.status(403).json({
        error: blockedByMe
          ? 'You blocked this user. Unblock to send messages.'
          : 'You cannot send messages to this user.',
      });
    }

    const expiresAt = computeMessageExpiry(expiryAnchor, conv.disappearing_seconds);

    const record = {
      id: msgId,
      conversation_id: body.conversationId,
      sender_id: auth.user.id,
      client_msg_id: body.clientMsgId,
      ciphertext: body.ciphertext,
      iv: body.iv,
      aad: body.aad,
      signature: body.signature,
      media_storage_path: body.mediaStoragePath ?? null,
      media_size_bytes: mediaBytes,
      is_edited: false,
      edited_at: null,
      is_silent: isSilent,
      scheduled_for: scheduledForIso,
      status: 'sent' as const,
      reactions: {},
      deleted_for_users: [],
      expires_at: expiresAt,
      created_at: now.toISOString(),
    };
    db.messages.push(record);
    if (!scheduledForIso) conv.last_message_at = now.toISOString();
    const senderRow = db.users.find((u) => u.id === auth.user.id);
    if (senderRow && mediaBytes > 0) senderRow.storage_bytes_used += mediaBytes;

    if (!scheduledForIso) {
      const recipientId =
        conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
      void sendPrivacySafePush(recipientId, {
        type: 'message',
        senderDisplayName: auth.user.displayName,
        conversationId: body.conversationId,
        silent: isSilent,
      });
    }

    return res.status(201).json({
      message: {
        id: record.id,
        conversationId: record.conversation_id,
        senderId: record.sender_id,
        clientMsgId: record.client_msg_id,
        ciphertext: record.ciphertext,
        iv: record.iv,
        aad: record.aad,
        signature: record.signature,
        mediaStoragePath: record.media_storage_path,
        mediaSizeBytes: record.media_size_bytes,
        isEdited: record.is_edited,
        editedAt: record.edited_at,
        isSilent: record.is_silent,
        scheduledFor: record.scheduled_for,
        status: record.status,
        reactions: record.reactions,
        expiresAt: record.expires_at,
        createdAt: record.created_at,
      },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
