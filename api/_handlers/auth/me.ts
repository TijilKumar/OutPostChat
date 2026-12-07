import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateRequest, ensureBlazeSeeded } from '../../_lib/security.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  await ensureBlazeSeeded();
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  return res.status(200).json({ user: auth.user });
}
