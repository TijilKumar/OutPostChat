import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getVapidConfig } from '../../_lib/push.js';
import { authenticateRequest } from '../../_lib/security.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const cfg = getVapidConfig();
  if (!cfg) {
    return res.status(200).json({ enabled: false, publicKey: null });
  }

  return res.status(200).json({ enabled: true, publicKey: cfg.publicKey });
}
