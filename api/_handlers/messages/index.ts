import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { sendPrivacySafePush } from '../../_lib/push.js';
import { computeMessageExpiry, purgeExpiredData } from '../../_lib/retention.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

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

      // Strict IDOR protection: requester MUST be a participant
      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        return res.status(404).json({ error: 'Conversation not found' });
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

      return res.status(200).json({
        messages: (rows ?? []).map((m) => ({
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
      return res.status(404).json({ error: 'Conversation not found' });
    }
    const nowMs = Date.now();
    db.messages = db.messages.filter((m) => !m.expires_at || new Date(m.expires_at).getTime() > nowMs);

    const msgs = db.messages
      .filter((m) => m.conversation_id === conversationId && !m.deleted_for_users.includes(auth.user.id))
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
    const mediaBytes = body.mediaSizeBytes ?? 0;

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: conv } = await sb
        .from('conversations')
        .select('id, participant_a, participant_b, disappearing_seconds')
        .eq('id', body.conversationId)
        .maybeSingle();

      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        return res.status(404).json({ error: 'Conversation not found' });
      }

      const expiresAt = computeMessageExpiry(now, conv.disappearing_seconds);

      const { data: inserted, error } = await sb
        .from('messages')
        .insert({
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
        })
        .select('*')
        .single();

      if (error || !inserted) {
        return res.status(500).json({ error: 'Failed to persist encrypted message' });
      }

      const postUpdates: Array<PromiseLike<unknown>> = [
        sb
          .from('conversations')
          .update({ last_message_at: now.toISOString() })
          .eq('id', body.conversationId),
      ];

      if (mediaBytes > 0) {
        postUpdates.push(
          sb
            .from('users')
            .update({ storage_bytes_used: auth.user.storageBytesUsed + mediaBytes })
            .eq('id', auth.user.id)
        );
      }

      await Promise.all(postUpdates);

      const recipientId =
        conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
      void sendPrivacySafePush(recipientId, {
        type: 'message',
        senderDisplayName: auth.user.displayName,
        conversationId: body.conversationId,
      });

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
          status: inserted.status,
          reactions: inserted.reactions ?? {},
          expiresAt: inserted.expires_at,
          createdAt: inserted.created_at,
        },
      });
    }

    // Sandbox
    const db = getSandboxDb();
    const conv = db.conversations.find((c) => c.id === body.conversationId);
    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
    }
    const expiresAt = computeMessageExpiry(now, conv.disappearing_seconds);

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
      status: 'sent' as const,
      reactions: {},
      deleted_for_users: [],
      expires_at: expiresAt,
      created_at: now.toISOString(),
    };
    db.messages.push(record);
    conv.last_message_at = now.toISOString();
    const senderRow = db.users.find((u) => u.id === auth.user.id);
    if (senderRow && mediaBytes > 0) senderRow.storage_bytes_used += mediaBytes;

    const recipientId =
      conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
    void sendPrivacySafePush(recipientId, {
      type: 'message',
      senderDisplayName: auth.user.displayName,
      conversationId: body.conversationId,
    });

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
        status: record.status,
        reactions: record.reactions,
        expiresAt: record.expires_at,
        createdAt: record.created_at,
      },
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
