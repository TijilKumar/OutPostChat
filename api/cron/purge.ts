import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { purgeExpiredData } from '../_lib/retention.js';

/**
 * Hourly Vercel Cron endpoint that purges encrypted messages, media blobs,
 * and stale conversations older than 36 hours even when no users are online.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const accept = String(req.headers.accept ?? '').toLowerCase();
  const fetchMode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase();
  if (fetchMode === 'navigate' || accept.includes('text/html')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const authHeader = String(req.headers.authorization ?? '');
    const expected = `Bearer ${cronSecret}`;
    const bufA = Buffer.from(authHeader, 'utf8');
    const bufB = Buffer.from(expected, 'utf8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
  } else if (
    process.env.NODE_ENV === 'production' &&
    (req.headers['x-vercel-cron'] !== '1' ||
      String(req.headers['user-agent'] ?? '') !== 'vercel-cron/1.0')
  ) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const result = await purgeExpiredData(true);
  return res.status(200).json({
    ok: true,
    retentionHours: 36,
    ...result,
    ranAt: new Date().toISOString(),
  });
}
