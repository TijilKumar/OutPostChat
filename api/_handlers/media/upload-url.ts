import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const uploadReqSchema = z
  .object({
    conversationId: z.string().uuid(),
    sizeBytes: z.number().int().min(1).max(26_214_400), // 25 MiB cap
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

  const rl = await checkRateLimit('upload', auth.user.id);
  if (!rl.success) {
    return res.status(429).json({ error: 'Upload rate limit exceeded' });
  }

  const parsed = uploadReqSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid media upload request' });
  }

  const { conversationId, sizeBytes } = parsed.data;
  const MAX_USER_STORAGE = 250 * 1024 * 1024;
  if (auth.user.storageBytesUsed + sizeBytes > MAX_USER_STORAGE) {
    return res.status(413).json({ error: 'Encrypted storage quota exceeded (250 MB limit)' });
  }
  const storagePath = `${conversationId}/${auth.user.id}/${crypto.randomUUID()}.enc`;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: conv } = await sb
      .from('conversations')
      .select('participant_a, participant_b')
      .eq('id', conversationId)
      .maybeSingle();

    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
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
  if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  return res.status(200).json({
    storagePath,
    signedUrl: `/api/media/sandbox-blob?path=${encodeURIComponent(storagePath)}`,
    token: 'sandbox',
  });
}
