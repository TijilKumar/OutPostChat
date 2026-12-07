import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit } from '../_lib/ratelimit';
import { getClientIpHash, issueLoginChallenge, verifySameOrigin } from '../_lib/security';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifySameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin challenge blocked' });
  }

  const ipHash = getClientIpHash(req);
  const rl = await checkRateLimit('auth', `chal:${ipHash}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many authentication attempts' });
  }

  res.setHeader('Cache-Control', 'no-store');
  const challenge = await issueLoginChallenge();
  return res.status(200).json(challenge);
}
