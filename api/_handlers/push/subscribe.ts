import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const subscriptionSchema = z
  .object({
    endpoint: z.string().url().startsWith('https://').max(1000),
    keys: z.object({
      p256dh: z.string().min(20).max(300),
      auth: z.string().min(10).max(200),
    }),
  })
  .strict();

const unsubscribeSchema = z
  .object({
    endpoint: z.string().url().startsWith('https://').max(1000),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (req.method === 'POST') {
    const parsed = subscriptionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid push subscription' });
    }

    const { endpoint, keys } = parsed.data;
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      await sb.from('push_subscriptions').upsert(
        {
          user_id: auth.user.id,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
        },
        { onConflict: 'endpoint' }
      );
      return res.status(200).json({ ok: true });
    }

    const db = getSandboxDb();
    const existing = db.push_subscriptions.find((s) => s.endpoint === endpoint);
    if (existing) {
      existing.user_id = auth.user.id;
      existing.p256dh = keys.p256dh;
      existing.auth = keys.auth;
    } else {
      db.push_subscriptions.push({
        id: crypto.randomUUID(),
        user_id: auth.user.id,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        created_at: new Date().toISOString(),
      });
    }
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'DELETE') {
    const parsed = unsubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid endpoint' });
    }
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      await sb
        .from('push_subscriptions')
        .delete()
        .eq('user_id', auth.user.id)
        .eq('endpoint', parsed.data.endpoint);
      return res.status(200).json({ ok: true });
    }

    const db = getSandboxDb();
    db.push_subscriptions = db.push_subscriptions.filter(
      (s) => !(s.user_id === auth.user.id && s.endpoint === parsed.data.endpoint)
    );
    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
