import type { VercelRequest, VercelResponse } from '@vercel/node';
import {
  authenticateRequest,
  clearAuthCookies,
  verifyCsrfAndOrigin,
} from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (auth) {
    const now = new Date().toISOString();
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      await sb.from('sessions').update({ revoked_at: now }).eq('id', auth.sessionId);
    } else {
      const s = getSandboxDb().sessions.find((item) => item.id === auth.sessionId);
      if (s) s.revoked_at = now;
    }
  }

  clearAuthCookies(res);
  return res.status(200).json({ ok: true });
}
