import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { createServerSrpChallenge, SRP_N } from '../../../src/lib/srp.js';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import {
  consumeLoginChallenge,
  deriveDummySrpRecord,
  ensureBlazeSeeded,
  getClientIpHash,
  isDeviceOrIpBanned,
  sealSrpSession,
  verifySameOrigin,
} from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const loginInitSchema = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/),
    A: z.string().regex(/^[0-9a-f]{768}$/i),
    challengeToken: z.string().min(20).max(240),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifySameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin login blocked' });
  }

  await ensureBlazeSeeded();

  const ipHash = getClientIpHash(req);
  const rl = await checkRateLimit('auth', `login-init:${ipHash}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }
  if (await isDeviceOrIpBanned(req)) {
    return res.status(403).json({ error: 'Access denied: this IP or device has been banned.' });
  }

  const parsed = loginInitSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid login initiation payload' });
  }

  const { username, A, challengeToken } = parsed.data;
  const AHex = A.toLowerCase();

  // Mandatory single-use username-bound challenge verification
  const challengeValid = await consumeLoginChallenge(challengeToken, username);
  if (!challengeValid) {
    return res.status(403).json({ error: 'Login challenge missing, expired, or already used' });
  }

  try {
    if (BigInt(`0x${AHex}`) % SRP_N === 0n) {
      return res.status(400).json({ error: 'Invalid SRP ephemeral value A' });
    }
  } catch {
    return res.status(400).json({ error: 'Invalid SRP ephemeral value A' });
  }

  let srpSalt: string | null = null;
  let srpVerifier: string | null = null;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: user } = await sb
      .from('users')
      .select('srp_salt, srp_verifier')
      .eq('username', username)
      .maybeSingle();
    srpSalt = user?.srp_salt ?? null;
    srpVerifier = user?.srp_verifier ?? null;
  } else {
    const db = getSandboxDb();
    const user = db.users.find((u) => u.username === username);
    srpSalt = user?.srp_salt ?? null;
    srpVerifier = user?.srp_verifier ?? null;
  }

  // Constant-shape dummy SRP parameters prevent username enumeration
  if (!srpSalt || !srpVerifier) {
    const dummy = deriveDummySrpRecord(username);
    srpSalt = dummy.srpSalt;
    srpVerifier = dummy.srpVerifier;
  }

  const { bHex, BHex } = await createServerSrpChallenge(srpVerifier);
  const srpSessionToken = await sealSrpSession({
    username,
    srpSalt,
    srpVerifier,
    AHex,
    bHex,
    BHex,
  });

  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    srpSalt,
    B: BHex,
    srpSessionToken,
  });
}
