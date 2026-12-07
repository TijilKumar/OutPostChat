import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const ALLOWED_REACTIONS = new Set(['', '👍', '❤️', '🔥', '😂', '😮', '😢', '🔐']);

const patchMessageSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('edit'),
    ciphertext: z.string().min(4).max(200_000),
    iv: z.string().min(12).max(64),
    signature: z.string().min(40).max(200),
  }),
  z.object({
    action: z.literal('react'),
    emoji: z.string().refine((v) => ALLOWED_REACTIONS.has(v), 'Unsupported reaction emoji'),
  }),
  z.object({
    action: z.literal('status'),
    status: z.enum(['delivered', 'read']),
  }),
]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const messageId = String(req.query.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(messageId)) {
    return res.status(400).json({ error: 'Invalid message ID' });
  }

  if (req.method === 'PATCH') {
    const parsed = patchMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid update payload' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: msg } = await sb.from('messages').select('*').eq('id', messageId).maybeSingle();
      if (!msg) return res.status(404).json({ error: 'Message not found' });

      const { data: conv } = await sb
        .from('conversations')
        .select('participant_a, participant_b')
        .eq('id', msg.conversation_id)
        .maybeSingle();

      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        return res.status(404).json({ error: 'Message not found' });
      }

      if (parsed.data.action === 'edit') {
        if (msg.sender_id !== auth.user.id) {
          return res.status(403).json({ error: 'Only the sender can edit this message' });
        }
        const now = new Date().toISOString();
        await sb
          .from('messages')
          .update({
            ciphertext: parsed.data.ciphertext,
            iv: parsed.data.iv,
            signature: parsed.data.signature,
            is_edited: true,
            edited_at: now,
          })
          .eq('id', messageId);
        return res.status(200).json({ ok: true, editedAt: now });
      }

      if (parsed.data.action === 'react') {
        const nextReactions = { ...(msg.reactions ?? {}) };
        if (!parsed.data.emoji) {
          delete nextReactions[auth.user.id];
        } else {
          nextReactions[auth.user.id] = parsed.data.emoji;
        }
        await sb.from('messages').update({ reactions: nextReactions }).eq('id', messageId);
        return res.status(200).json({ ok: true, reactions: nextReactions });
      }

      if (parsed.data.action === 'status') {
        if (msg.sender_id === auth.user.id) {
          return res.status(400).json({ error: 'Cannot mark own message as read' });
        }
        await sb.from('messages').update({ status: parsed.data.status }).eq('id', messageId);
        return res.status(200).json({ ok: true, status: parsed.data.status });
      }
    }

    // Sandbox
    const db = getSandboxDb();
    const msg = db.messages.find((m) => m.id === messageId);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    const conv = db.conversations.find((c) => c.id === msg.conversation_id);
    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      return res.status(404).json({ error: 'Message not found' });
    }

    if (parsed.data.action === 'edit') {
      if (msg.sender_id !== auth.user.id) {
        return res.status(403).json({ error: 'Only the sender can edit this message' });
      }
      msg.ciphertext = parsed.data.ciphertext;
      msg.iv = parsed.data.iv;
      msg.signature = parsed.data.signature;
      msg.is_edited = true;
      msg.edited_at = new Date().toISOString();
      return res.status(200).json({ ok: true, editedAt: msg.edited_at });
    }
    if (parsed.data.action === 'react') {
      if (!parsed.data.emoji) {
        delete msg.reactions[auth.user.id];
      } else {
        msg.reactions[auth.user.id] = parsed.data.emoji;
      }
      return res.status(200).json({ ok: true, reactions: { ...msg.reactions } });
    }
    if (parsed.data.action === 'status') {
      if (msg.sender_id !== auth.user.id) {
        msg.status = parsed.data.status;
      }
      return res.status(200).json({ ok: true, status: msg.status });
    }
  }

  if (req.method === 'DELETE') {
    const mode = String(req.query.mode ?? 'me');
    if (mode !== 'me' && mode !== 'everyone') {
      return res.status(400).json({ error: 'Invalid delete mode' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: msg } = await sb.from('messages').select('*').eq('id', messageId).maybeSingle();
      if (!msg) return res.status(404).json({ error: 'Message not found' });

      const { data: conv } = await sb
        .from('conversations')
        .select('participant_a, participant_b')
        .eq('id', msg.conversation_id)
        .maybeSingle();

      if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
        return res.status(404).json({ error: 'Message not found' });
      }

      if (mode === 'me') {
        const nextDeleted = Array.from(new Set([...(msg.deleted_for_users ?? []), auth.user.id]));
        await sb.from('messages').update({ deleted_for_users: nextDeleted }).eq('id', messageId);
        return res.status(200).json({ ok: true, mode: 'me' });
      }

      // Delete for Everyone: only sender allowed; wipe ciphertext & encrypted blob permanently
      if (msg.sender_id !== auth.user.id) {
        return res.status(403).json({ error: 'Only the sender can delete for everyone' });
      }
      if (msg.media_storage_path) {
        await sb.storage.from('encrypted-media').remove([msg.media_storage_path]);
        if (msg.media_size_bytes > 0) {
          await sb
            .from('users')
            .update({
              storage_bytes_used: Math.max(0, auth.user.storageBytesUsed - Number(msg.media_size_bytes)),
            })
            .eq('id', auth.user.id);
        }
      }
      await sb.from('messages').delete().eq('id', messageId);
      return res.status(200).json({ ok: true, mode: 'everyone', conversationId: msg.conversation_id });
    }

    // Sandbox
    const db = getSandboxDb();
    const idx = db.messages.findIndex((m) => m.id === messageId);
    if (idx === -1) return res.status(404).json({ error: 'Message not found' });
    const msg = db.messages[idx];
    const conv = db.conversations.find((c) => c.id === msg.conversation_id);
    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      return res.status(404).json({ error: 'Message not found' });
    }

    if (mode === 'me') {
      if (!msg.deleted_for_users.includes(auth.user.id)) {
        msg.deleted_for_users.push(auth.user.id);
      }
      return res.status(200).json({ ok: true, mode: 'me' });
    }

    if (msg.sender_id !== auth.user.id) {
      return res.status(403).json({ error: 'Only the sender can delete for everyone' });
    }
    if (msg.media_storage_path) {
      db.blobs.delete(msg.media_storage_path);
      const sender = db.users.find((u) => u.id === auth.user.id);
      if (sender) sender.storage_bytes_used = Math.max(0, sender.storage_bytes_used - msg.media_size_bytes);
    }
    db.messages.splice(idx, 1);
    return res.status(200).json({ ok: true, mode: 'everyone', conversationId: msg.conversation_id });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
