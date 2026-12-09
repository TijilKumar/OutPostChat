import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const downloadSchema = z
  .object({
    storagePath: z.string().min(10).max(300),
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

  const parsed = downloadSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid storagePath' });
  }

  const { storagePath } = parsed.data;
  if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.enc$/i.test(storagePath)) {
    return res.status(400).json({ error: 'Invalid storagePath format' });
  }
  const conversationId = storagePath.split('/')[0];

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
      return res.status(404).json({ error: 'Not found' });
    }

    const { data, error } = await sb.storage
      .from('encrypted-media')
      .createSignedUrl(storagePath, 120);

    if (error || !data) {
      return res.status(404).json({ error: 'Media blob not found' });
    }

    return res.status(200).json({ signedUrl: data.signedUrl });
  }

  const db = getSandboxDb();
  const conv = db.conversations.find((c) => c.id === conversationId);
  const isDmParticipant =
    conv && (conv.participant_a === auth.user.id || conv.participant_b === auth.user.id);
  const isGrpMember = db.group_members.some(
    (gm) => gm.group_id === conversationId && gm.user_id === auth.user.id
  );
  if (!isDmParticipant && !isGrpMember) {
    return res.status(404).json({ error: 'Not found' });
  }
  return res.status(200).json({
    signedUrl: `/api/media/sandbox-blob?path=${encodeURIComponent(storagePath)}`,
  });
}
