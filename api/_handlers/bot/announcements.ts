import type { VercelRequest, VercelResponse } from '@vercel/node';
import { purgeExpiredData } from '../../_lib/retention.js';
import { authenticateRequest } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const WELCOME_ANNOUNCEMENT = {
  id: 'outpostchat-welcome',
  text: 'Welcome to OutPostChat! This is the official OutPostChat announcement bot. Platform updates, security notices, and operator broadcasts from @blaze will appear here. All chats and database payloads automatically wipe every 36 hours.',
  createdAt: new Date().toISOString(),
  isSystemDefault: true,
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  await purgeExpiredData();
  const nowIso = new Date().toISOString();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data } = await sb
      .from('bot_announcements')
      .select('id, text, created_at')
      .gt('expires_at', nowIso)
      .order('created_at', { ascending: true })
      .limit(50);

    const items = [
      WELCOME_ANNOUNCEMENT,
      ...(data ?? []).map((row) => ({
        id: row.id,
        text: row.text,
        createdAt: row.created_at,
        isSystemDefault: false,
      })),
    ];
    return res.status(200).json({ announcements: items });
  }

  const db = getSandboxDb();
  const active = db.bot_announcements
    .filter((a) => new Date(a.expires_at).getTime() > Date.now())
    .map((a) => ({
      id: a.id,
      text: a.text,
      createdAt: a.created_at,
      isSystemDefault: false,
    }));

  return res.status(200).json({
    announcements: [WELCOME_ANNOUNCEMENT, ...active],
  });
}
