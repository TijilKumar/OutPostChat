import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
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
    action: z.literal('vote'),
    optionIndices: z.array(z.number().int().min(0).max(15)).max(16),
  }),
  z.object({
    action: z.literal('status'),
    status: z.enum(['delivered', 'read']),
  }),
  z.object({
    action: z.literal('send_now'),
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
    const rl = await checkRateLimit('message', `patch:${auth.user.id}`);
    if (!rl.success) {
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    const parsed = patchMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid update payload' });
    }

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: msg } = await sb.from('messages').select('*').eq('id', messageId).maybeSingle();
      if (!msg) {
        const { data: gMsg } = await sb
          .from('group_messages')
          .select('*')
          .eq('id', messageId)
          .maybeSingle();
        if (!gMsg) return res.status(404).json({ error: 'Message not found' });

        const { data: member } = await sb
          .from('group_members')
          .select('id')
          .eq('group_id', gMsg.group_id)
          .eq('user_id', auth.user.id)
          .maybeSingle();
        if (!member) return res.status(404).json({ error: 'Message not found' });

        if (parsed.data.action === 'edit') {
          if (gMsg.sender_id !== auth.user.id) {
            return res.status(403).json({ error: 'Only the sender can edit this message' });
          }
          const now = new Date().toISOString();
          await sb
            .from('group_messages')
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

        if (parsed.data.action === 'react' || parsed.data.action === 'vote') {
          const nextReactions = { ...(gMsg.reactions ?? {}) };
          if (parsed.data.action === 'react') {
            if (!parsed.data.emoji) {
              delete nextReactions[auth.user.id];
            } else {
              nextReactions[auth.user.id] = parsed.data.emoji;
            }
          } else {
            const uniqueIdx = Array.from(new Set(parsed.data.optionIndices)).sort((a, b) => a - b);
            if (uniqueIdx.length === 0) {
              delete nextReactions[auth.user.id];
            } else {
              nextReactions[auth.user.id] = `poll:${uniqueIdx.join(',')}`;
            }
          }
          await sb.from('group_messages').update({ reactions: nextReactions }).eq('id', messageId);
          return res.status(200).json({ ok: true, reactions: nextReactions });
        }

        if (parsed.data.action === 'status') {
          return res.status(200).json({ ok: true, status: 'delivered' });
        }
        if (parsed.data.action === 'send_now') {
          if (gMsg.sender_id !== auth.user.id) {
            return res.status(403).json({ error: 'Only the sender can dispatch scheduled messages' });
          }
          const nowIso = new Date().toISOString();
          await Promise.all([
            sb.from('group_messages').update({ scheduled_for: null }).eq('id', messageId),
            sb.from('groups').update({ last_message_at: nowIso }).eq('id', gMsg.group_id),
          ]);
          return res.status(200).json({ ok: true, scheduledFor: null });
        }
      }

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
      if (parsed.data.action === 'send_now') {
        if (msg.sender_id !== auth.user.id) {
          return res.status(403).json({ error: 'Only the sender can dispatch scheduled messages' });
        }
        const nowIso = new Date().toISOString();
        await Promise.all([
          sb.from('messages').update({ scheduled_for: null }).eq('id', messageId),
          sb.from('conversations').update({ last_message_at: nowIso }).eq('id', msg.conversation_id),
        ]);
        return res.status(200).json({ ok: true, scheduledFor: null });
      }
    }

    // Sandbox
    const db = getSandboxDb();
    const msg = db.messages.find((m) => m.id === messageId);
    if (!msg) {
      const gMsg = db.group_messages.find((m) => m.id === messageId);
      if (!gMsg) return res.status(404).json({ error: 'Message not found' });
      const isGrpMember = db.group_members.some(
        (gm) => gm.group_id === gMsg.group_id && gm.user_id === auth.user.id
      );
      if (!isGrpMember) return res.status(404).json({ error: 'Message not found' });

      if (parsed.data.action === 'edit') {
        if (gMsg.sender_id !== auth.user.id) {
          return res.status(403).json({ error: 'Only the sender can edit this message' });
        }
        gMsg.ciphertext = parsed.data.ciphertext;
        gMsg.iv = parsed.data.iv;
        gMsg.signature = parsed.data.signature;
        gMsg.is_edited = true;
        gMsg.edited_at = new Date().toISOString();
        return res.status(200).json({ ok: true, editedAt: gMsg.edited_at });
      }
      if (parsed.data.action === 'react' || parsed.data.action === 'vote') {
        const nextReactions = { ...(gMsg.reactions ?? {}) };
        if (parsed.data.action === 'react') {
          if (!parsed.data.emoji) {
            delete nextReactions[auth.user.id];
          } else {
            nextReactions[auth.user.id] = parsed.data.emoji;
          }
        } else {
          const uniqueIdx = Array.from(new Set(parsed.data.optionIndices)).sort((a, b) => a - b);
          if (uniqueIdx.length === 0) {
            delete nextReactions[auth.user.id];
          } else {
            nextReactions[auth.user.id] = `poll:${uniqueIdx.join(',')}`;
          }
        }
        gMsg.reactions = nextReactions;
        return res.status(200).json({ ok: true, reactions: { ...gMsg.reactions } });
      }
      if (parsed.data.action === 'status') {
        return res.status(200).json({ ok: true, status: 'delivered' });
      }
      if (parsed.data.action === 'send_now') {
        if (gMsg.sender_id !== auth.user.id) {
          return res.status(403).json({ error: 'Only the sender can dispatch scheduled messages' });
        }
        gMsg.scheduled_for = null;
        return res.status(200).json({ ok: true, scheduledFor: null });
      }
      return res.status(400).json({ error: 'Unsupported action' });
    }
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
    if (parsed.data.action === 'send_now') {
      if (msg.sender_id !== auth.user.id) {
        return res.status(403).json({ error: 'Only the sender can dispatch scheduled messages' });
      }
      msg.scheduled_for = null;
      return res.status(200).json({ ok: true, scheduledFor: null });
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
      if (!msg) {
        const { data: gMsg } = await sb
          .from('group_messages')
          .select('*')
          .eq('id', messageId)
          .maybeSingle();
        if (!gMsg) return res.status(404).json({ error: 'Message not found' });

        const { data: member } = await sb
          .from('group_members')
          .select('id')
          .eq('group_id', gMsg.group_id)
          .eq('user_id', auth.user.id)
          .maybeSingle();
        if (!member) return res.status(404).json({ error: 'Message not found' });

        if (mode === 'me') {
          const nextDeleted = Array.from(new Set([...(gMsg.deleted_for_users ?? []), auth.user.id]));
          await sb.from('group_messages').update({ deleted_for_users: nextDeleted }).eq('id', messageId);
          return res.status(200).json({ ok: true, mode: 'me' });
        }
        if (gMsg.sender_id !== auth.user.id) {
          return res.status(403).json({ error: 'Only the sender can delete for everyone' });
        }
        if (gMsg.media_storage_path) {
          await sb.storage.from('encrypted-media').remove([gMsg.media_storage_path]);
          if (gMsg.media_size_bytes > 0) {
            await sb
              .from('users')
              .update({
                storage_bytes_used: Math.max(0, auth.user.storageBytesUsed - Number(gMsg.media_size_bytes)),
              })
              .eq('id', auth.user.id);
          }
        }
        await sb.from('group_messages').delete().eq('id', messageId);
        return res.status(200).json({ ok: true, mode: 'everyone', conversationId: gMsg.group_id });
      }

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
    if (idx === -1) {
      const gIdx = db.group_messages.findIndex((m) => m.id === messageId);
      if (gIdx === -1) return res.status(404).json({ error: 'Message not found' });
      const gMsg = db.group_messages[gIdx];
      const isGrpMember = db.group_members.some(
        (gm) => gm.group_id === gMsg.group_id && gm.user_id === auth.user.id
      );
      if (!isGrpMember) return res.status(404).json({ error: 'Message not found' });

      if (mode === 'me') {
        if (!gMsg.deleted_for_users.includes(auth.user.id)) {
          gMsg.deleted_for_users.push(auth.user.id);
        }
        return res.status(200).json({ ok: true, mode: 'me' });
      }
      if (gMsg.sender_id !== auth.user.id) {
        return res.status(403).json({ error: 'Only the sender can delete for everyone' });
      }
      if (gMsg.media_storage_path) {
        db.blobs.delete(gMsg.media_storage_path);
        const sender = db.users.find((u) => u.id === auth.user.id);
        if (sender) sender.storage_bytes_used = Math.max(0, sender.storage_bytes_used - gMsg.media_size_bytes);
      }
      db.group_messages.splice(gIdx, 1);
      return res.status(200).json({ ok: true, mode: 'everyone', conversationId: gMsg.group_id });
    }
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
