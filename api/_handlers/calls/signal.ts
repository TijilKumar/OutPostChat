import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { sendPrivacySafePush } from '../../_lib/push.js';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';
import { checkPairBlockedSandbox, checkPairBlockedSupabase } from '../users/block.js';

const signalPostSchema = z
  .object({
    targetUserId: z.string().uuid(),
    conversationId: z.string().uuid(),
    signal: z.record(z.unknown()),
  })
  .strict();

interface QueuedSignal {
  fromUserId: string;
  signal: Record<string, unknown>;
  expiresAt: number;
}

const globalSignals = globalThis as unknown as {
  __outpostCallSignals?: Map<string, QueuedSignal[]>;
};

function getSignalMap(): Map<string, QueuedSignal[]> {
  if (!globalSignals.__outpostCallSignals) {
    globalSignals.__outpostCallSignals = new Map();
  }
  return globalSignals.__outpostCallSignals;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const map = getSignalMap();
  const now = Date.now();

  if (req.method === 'GET') {
    const queue = map.get(auth.user.id) ?? [];
    map.delete(auth.user.id);
    const valid = queue.filter((q) => q.expiresAt > now).map((q) => q.signal);
    return res.status(200).json({ signals: valid });
  }

  if (req.method === 'POST') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }

    const parsed = signalPostSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid call signal payload' });
    }

    const { targetUserId, conversationId, signal } = parsed.data;
    if (targetUserId === auth.user.id) {
      return res.status(400).json({ error: 'Cannot signal self' });
    }

    // Strict IDOR protection: verify both caller and target belong to conversationId
    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: conv } = await sb
        .from('conversations')
        .select('participant_a, participant_b')
        .eq('id', conversationId)
        .maybeSingle();

      const validMembers =
        conv &&
        ((conv.participant_a === auth.user.id && conv.participant_b === targetUserId) ||
          (conv.participant_b === auth.user.id && conv.participant_a === targetUserId));
      if (!validMembers) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      const blk = await checkPairBlockedSupabase(sb, auth.user.id, targetUserId);
      if (blk.blockedByMe || blk.blockedMe) {
        return res.status(403).json({ error: 'Call blocked due to user block status' });
      }
    } else {
      const db = getSandboxDb();
      const conv = db.conversations.find((c) => c.id === conversationId);
      const validMembers =
        conv &&
        ((conv.participant_a === auth.user.id && conv.participant_b === targetUserId) ||
          (conv.participant_b === auth.user.id && conv.participant_a === targetUserId));
      if (!validMembers) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      const blk = checkPairBlockedSandbox(auth.user.id, targetUserId);
      if (blk.blockedByMe || blk.blockedMe) {
        return res.status(403).json({ error: 'Call blocked due to user block status' });
      }
    }

    const existing = (map.get(targetUserId) ?? []).filter((q) => q.expiresAt > now);
    existing.push({
      fromUserId: auth.user.id,
      signal,
      expiresAt: now + 60_000,
    });
    map.set(targetUserId, existing.slice(-50));

    if (signal.type === 'call:invite') {
      void sendPrivacySafePush(targetUserId, {
        type: 'call',
        senderDisplayName: auth.user.displayName,
        conversationId,
        callId: typeof signal.callId === 'string' ? signal.callId : undefined,
      });
    }

    return res.status(200).json({ ok: true });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
