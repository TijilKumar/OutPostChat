import type { VercelRequest, VercelResponse } from '@vercel/node';
import { purgeExpiredData } from '../../_lib/retention.js';
import { ensureBlazeSeeded } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  await ensureBlazeSeeded();
  await purgeExpiredData();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data } = await sb
      .from('system_settings')
      .select('maintenance_mode, registration_open, broadcast_banner')
      .eq('id', 1)
      .maybeSingle();

    return res.status(200).json({
      maintenanceMode: Boolean(data?.maintenance_mode ?? false),
      registrationOpen: Boolean(data?.registration_open ?? true),
      broadcastBanner: String(data?.broadcast_banner ?? ''),
      mode: 'supabase',
    });
  }

  const s = getSandboxDb().system_settings;
  return res.status(200).json({
    maintenanceMode: s.maintenance_mode,
    registrationOpen: s.registration_open,
    broadcastBanner: s.broadcast_banner,
    mode: 'sandbox',
  });
}
