import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit, reservePendingUploadQuota } from '../../_lib/ratelimit.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';
import { checkPairBlockedSandbox, checkPairBlockedSupabase } from '../users/block.js';

const uploadReqSchema = z
  .object({
    conversationId: z.string().uuid(),
    sizeBytes: z.number().int().min(1).max(26_214_400), // 25 MiB cap
  })
  .strict();

export const MAX_USER_STORAGE_BYTES = 250 * 1024 * 1024;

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

  const rl = await checkRateLimit('upload', auth.user.id);
  if (!rl.success) {
    return res.status(429).json({ error: 'Upload rate limit exceeded' });
  }

  const parsed = uploadReqSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid media upload request' });
  }

  const { conversationId, sizeBytes } = parsed.data;
  const storagePath = `${conversationId}/${auth.user.id}/${crypto.randomUUID()}.enc`;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const [{ data: conv }, { data: groupMember }] = await Promise.all([
      sb
        .from('conversations')
        .select('participant_a, participant_b')
        .eq('id', conversationId)
        .maybeSingle(),
      sb
        .from('group_members')
        .select('id')
        .eq('group_id', conversationId)
        .eq('user_id', auth.user.id)
        .maybeSingle(),
    ]);

    const isDmParticipant =
      conv && (conv.participant_a === auth.user.id || conv.participant_b === auth.user.id);
    if (!isDmParticipant && !groupMember) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (isDmParticipant && conv) {
      const peerId = conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
      const { blockedByMe, blockedMe } = await checkPairBlockedSupabase(sb, auth.user.id, peerId);
      if (blockedByMe || blockedMe) {
        return res.status(403).json({ error: 'Cannot upload media to a blocked conversation' });
      }
    }

    const reserved = await reservePendingUploadQuota(
      auth.user.id,
      storagePath,
      sizeBytes,
      auth.user.storageBytesUsed,
      MAX_USER_STORAGE_BYTES
    );
    if (!reserved) {
      return res.status(413).json({ error: 'Encrypted storage quota exceeded (250 MB limit)' });
    }

    const { data, error } = await sb.storage
      .from('encrypted-media')
      .createSignedUploadUrl(storagePath);

    if (error || !data) {
      return res.status(500).json({ error: 'Failed to create signed upload URL' });
    }

    return res.status(200).json({
      storagePath,
      signedUrl: data.signedUrl,
      token: data.token,
    });
  }

  const db = getSandboxDb();
  const conv = db.conversations.find((c) => c.id === conversationId);
  const isDmParticipant =
    conv && (conv.participant_a === auth.user.id || conv.participant_b === auth.user.id);
  const isGrpMember = db.group_members.some(
    (gm) => gm.group_id === conversationId && gm.user_id === auth.user.id
  );
  if (!isDmParticipant && !isGrpMember) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  if (isDmParticipant && conv) {
    const peerId = conv.participant_a === auth.user.id ? conv.participant_b : conv.participant_a;
    const { blockedByMe, blockedMe } = checkPairBlockedSandbox(auth.user.id, peerId);
    if (blockedByMe || blockedMe) {
      return res.status(403).json({ error: 'Cannot upload media to a blocked conversation' });
    }
  }

  const reserved = await reservePendingUploadQuota(
    auth.user.id,
    storagePath,
    sizeBytes,
    auth.user.storageBytesUsed,
    MAX_USER_STORAGE_BYTES
  );
  if (!reserved) {
    return res.status(413).json({ error: 'Encrypted storage quota exceeded (250 MB limit)' });
  }

  db.reserved_uploads.set(storagePath, {
    user_id: auth.user.id,
    size_bytes: sizeBytes,
    expires_at: Date.now() + 15 * 60 * 1000,
  });

  return res.status(200).json({
    storagePath,
    signedUrl: `/api/media/sandbox-blob?path=${encodeURIComponent(storagePath)}`,
    token: 'sandbox',
  });
}
