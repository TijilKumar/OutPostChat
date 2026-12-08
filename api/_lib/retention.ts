import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from './supabase.js';

export const MAX_RETENTION_HOURS = 36;
export const MAX_RETENTION_MS = MAX_RETENTION_HOURS * 60 * 60 * 1000;
export const MAX_RETENTION_SECONDS = MAX_RETENTION_HOURS * 60 * 60;

const globalRetention = globalThis as unknown as {
  __lastRetentionSweepAt?: number;
  __lastPurgeStats?: { purgedMessages: number; purgedConversations: number; lastRunAt: string };
};

export function getLastPurgeStats() {
  return (
    globalRetention.__lastPurgeStats ?? {
      purgedMessages: 0,
      purgedConversations: 0,
      lastRunAt: new Date().toISOString(),
    }
  );
}

/**
 * Computes effective expiration timestamp: strictly capped at 36 hours max
 * (or shorter if the conversation has a shorter disappearing timer).
 */
export function computeMessageExpiry(
  now: Date,
  disappearingSeconds: number
): string {
  const effectiveSeconds =
    disappearingSeconds > 0
      ? Math.min(disappearingSeconds, MAX_RETENTION_SECONDS)
      : MAX_RETENTION_SECONDS;
  return new Date(now.getTime() + effectiveSeconds * 1000).toISOString();
}

/**
 * Purges messages older than 36 hours (or past expires_at), removes their
 * encrypted storage blobs, removes stale empty conversations > 36h old,
 * and cleans up expired sessions.
 */
export async function purgeExpiredData(force = false): Promise<{
  purgedMessages: number;
  purgedConversations: number;
}> {
  const nowMs = Date.now();
  if (!force && globalRetention.__lastRetentionSweepAt && nowMs - globalRetention.__lastRetentionSweepAt < 30_000) {
    return { purgedMessages: 0, purgedConversations: 0 };
  }
  globalRetention.__lastRetentionSweepAt = nowMs;

  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - MAX_RETENTION_MS).toISOString();
  let purgedMessages = 0;
  let purgedConversations = 0;

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    // 1. Find expired messages (> 36h old or past expires_at) to clean up media blobs
    const { data: expiredMsgs } = await sb
      .from('messages')
      .select('id, sender_id, media_storage_path, media_size_bytes')
      .or(`expires_at.lte.${nowIso},created_at.lte.${cutoffIso}`)
      .limit(500);

    if (expiredMsgs && expiredMsgs.length > 0) {
      const blobPaths = expiredMsgs
        .map((m) => m.media_storage_path)
        .filter((p): p is string => Boolean(p));

      if (blobPaths.length > 0) {
        await sb.storage.from('encrypted-media').remove(blobPaths);
      }

      const ids = expiredMsgs.map((m) => m.id);
      await sb.from('messages').delete().in('id', ids);
      purgedMessages = ids.length;
    }

    // 2. Delete conversations inactive for > 36h (no messages within last 36h)
    const { data: staleConvs } = await sb
      .from('conversations')
      .select('id')
      .lte('last_message_at', cutoffIso)
      .limit(200);

    if (staleConvs && staleConvs.length > 0) {
      const staleIds = staleConvs.map((c) => c.id);
      await sb.from('conversations').delete().in('id', staleIds);
      purgedConversations = staleIds.length;
    }

    // 3. Clean expired sessions, bot announcements & group messages > 36h
    await sb.from('sessions').delete().lte('expires_at', nowIso);
    await sb.from('bot_announcements').delete().lte('expires_at', nowIso);
    try {
      const { data: expiredGroupMsgs } = await sb
        .from('group_messages')
        .select('id, media_storage_path')
        .or(`expires_at.lte.${nowIso},created_at.lte.${cutoffIso}`)
        .limit(500);
      if (expiredGroupMsgs && expiredGroupMsgs.length > 0) {
        const gBlobs = expiredGroupMsgs
          .map((m) => m.media_storage_path)
          .filter((p): p is string => Boolean(p));
        if (gBlobs.length > 0) {
          await sb.storage.from('encrypted-media').remove(gBlobs);
        }
        await sb
          .from('group_messages')
          .delete()
          .in(
            'id',
            expiredGroupMsgs.map((m) => m.id)
          );
        purgedMessages += expiredGroupMsgs.length;
      }
    } catch {
      // group_messages table may not be migrated yet
    }

    globalRetention.__lastPurgeStats = {
      purgedMessages,
      purgedConversations,
      lastRunAt: nowIso,
    };
    return { purgedMessages, purgedConversations };
  }

  // Sandbox in-memory purge
  const db = getSandboxDb();
  const cutoffMs = nowMs - MAX_RETENTION_MS;

  const keptMessages: typeof db.messages = [];
  for (const m of db.messages) {
    const expMs = m.expires_at ? new Date(m.expires_at).getTime() : new Date(m.created_at).getTime() + MAX_RETENTION_MS;
    const createdMs = new Date(m.created_at).getTime();
    if (expMs <= nowMs || createdMs <= cutoffMs) {
      purgedMessages += 1;
      if (m.media_storage_path) {
        db.blobs.delete(m.media_storage_path);
        const sender = db.users.find((u) => u.id === m.sender_id);
        if (sender && m.media_size_bytes > 0) {
          sender.storage_bytes_used = Math.max(0, sender.storage_bytes_used - m.media_size_bytes);
        }
      }
    } else {
      keptMessages.push(m);
    }
  }
  db.messages = keptMessages;

  const beforeConvs = db.conversations.length;
  db.conversations = db.conversations.filter((c) => {
    const hasRecentMessages = db.messages.some((m) => m.conversation_id === c.id);
    if (hasRecentMessages) return true;
    return new Date(c.last_message_at).getTime() > cutoffMs;
  });
  purgedConversations = beforeConvs - db.conversations.length;

  db.sessions = db.sessions.filter((s) => new Date(s.expires_at).getTime() > nowMs);
  db.bot_announcements = db.bot_announcements.filter(
    (a) => new Date(a.expires_at).getTime() > nowMs
  );
  db.group_messages = db.group_messages.filter((m) => {
    const expMs = m.expires_at ? new Date(m.expires_at).getTime() : new Date(m.created_at).getTime() + MAX_RETENTION_MS;
    const createdMs = new Date(m.created_at).getTime();
    if (expMs <= nowMs || createdMs <= cutoffMs) {
      purgedMessages += 1;
      if (m.media_storage_path) db.blobs.delete(m.media_storage_path);
      return false;
    }
    return true;
  });

  globalRetention.__lastPurgeStats = {
    purgedMessages,
    purgedConversations,
    lastRunAt: nowIso,
  };
  return { purgedMessages, purgedConversations };
}
