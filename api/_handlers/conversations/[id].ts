import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const patchSchema = z
  .object({
    disappearingSeconds: z.number().int().min(0).max(2_592_000),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'PATCH') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const convId = String(req.query.id ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(convId)) {
    return res.status(400).json({ error: 'Invalid conversation ID' });
  }

  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid disappearing timer value' });
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: conv } = await sb
      .from('conversations')
      .select('id, participant_a, participant_b')
      .eq('id', convId)
      .maybeSingle();

    if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    await sb
      .from('conversations')
      .update({ disappearing_seconds: parsed.data.disappearingSeconds })
      .eq('id', convId);

    return res.status(200).json({ ok: true, disappearingSeconds: parsed.data.disappearingSeconds });
  }

  const db = getSandboxDb();
  const conv = db.conversations.find((c) => c.id === convId);
  if (!conv || (conv.participant_a !== auth.user.id && conv.participant_b !== auth.user.id)) {
    return res.status(404).json({ error: 'Conversation not found' });
  }
  conv.disappearing_seconds = parsed.data.disappearingSeconds;
  return res.status(200).json({ ok: true, disappearingSeconds: conv.disappearing_seconds });
}
