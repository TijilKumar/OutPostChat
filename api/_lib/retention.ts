import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from './supabase.js';

export const MAX_RETENTION_HOURS = 36;
export const MAX_RETENTION_MS = MAX_RETENTION_HOURS * 60 * 60 * 1000;
export const MAX_RETENTION_SECONDS = MAX_RETENTION_HOURS * 60 * 60;
export const INACTIVE_ACCOUNT_DAYS = 28;
export const INACTIVE_ACCOUNT_MS = INACTIVE_ACCOUNT_DAYS * 24 * 60 * 60 * 1000;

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
  purgedInactiveUsers?: number;
}> {
  const nowMs = Date.now();
  if (!force && globalRetention.__lastRetentionSweepAt && nowMs - globalRetention.__lastRetentionSweepAt < 30_000) {
    return { purgedMessages: 0, purgedConversations: 0, purgedInactiveUsers: 0 };
  }
  globalRetention.__lastRetentionSweepAt = nowMs;

  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - MAX_RETENTION_MS).toISOString();
  const inactiveCutoffIso = new Date(nowMs - INACTIVE_ACCOUNT_MS).toISOString();
  let purgedMessages = 0;
  let purgedConversations = 0;
  let purgedInactiveUsers = 0;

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

    // 4. Permanently delete accounts inactive for 4 weeks (28 days), excluding SUPER_ADMIN/blaze
    try {
      const { data: inactiveUsers } = await sb
        .from('users')
        .select('id')
        .neq('username', 'blaze')
        .neq('role', 'SUPER_ADMIN')
        .lte('last_seen_at', inactiveCutoffIso)
        .lte('created_at', inactiveCutoffIso)
        .limit(100);

      if (inactiveUsers && inactiveUsers.length > 0) {
        const inactiveIds = inactiveUsers.map((u) => u.id);
        const [{ data: uMsgs }, { data: uGMsgs }] = await Promise.all([
          sb.from('messages').select('media_storage_path').in('sender_id', inactiveIds),
          sb.from('group_messages').select('media_storage_path').in('sender_id', inactiveIds),
        ]);
        const userBlobs = [...(uMsgs ?? []), ...(uGMsgs ?? [])]
          .map((m) => m.media_storage_path)
          .filter((p): p is string => Boolean(p));
        if (userBlobs.length > 0) {
          await sb.storage.from('encrypted-media').remove(userBlobs);
        }
        await sb.from('users').delete().in('id', inactiveIds);
        purgedInactiveUsers = inactiveIds.length;
      }
    } catch {
      // Ignore transient inactivity sweep error
    }

    // 5. Promote due scheduled messages so recipients receive them
    try {
      await sb
        .from('messages')
        .update({ scheduled_for: null })
        .not('scheduled_for', 'is', null)
        .lte('scheduled_for', nowIso);
      await sb
        .from('group_messages')
        .update({ scheduled_for: null })
        .not('scheduled_for', 'is', null)
        .lte('scheduled_for', nowIso);
    } catch {
      // Ignore if scheduled_for column is not migrated yet
    }

    globalRetention.__lastPurgeStats = {
      purgedMessages,
      purgedConversations,
      lastRunAt: nowIso,
    };
    return { purgedMessages, purgedConversations, purgedInactiveUsers };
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

  // 3b. Promote due scheduled messages in Sandbox
  for (const m of db.messages) {
    if (m.scheduled_for && new Date(m.scheduled_for).getTime() <= nowMs) {
      m.scheduled_for = null;
    }
  }
  for (const gm of db.group_messages) {
    if (gm.scheduled_for && new Date(gm.scheduled_for).getTime() <= nowMs) {
      gm.scheduled_for = null;
    }
  }

  // 4. Permanently delete accounts inactive for >= 4 weeks (28 days), excluding SUPER_ADMIN/blaze
  const inactiveCutoffMs = nowMs - INACTIVE_ACCOUNT_MS;
  const expiredUserIds = new Set<string>();
  db.users = db.users.filter((u) => {
    if (u.username === 'blaze' || u.role === 'SUPER_ADMIN') return true;
    const lastSeenMs = new Date(u.last_seen_at).getTime();
    const createdMs = new Date(u.created_at).getTime();
    if (lastSeenMs <= inactiveCutoffMs && createdMs <= inactiveCutoffMs) {
      expiredUserIds.add(u.id);
      purgedInactiveUsers += 1;
      return false;
    }
    return true;
  });

  if (expiredUserIds.size > 0) {
    db.sessions = db.sessions.filter((s) => !expiredUserIds.has(s.user_id));
    db.user_prekeys = db.user_prekeys.filter((p) => !expiredUserIds.has(p.user_id));
    db.push_subscriptions = db.push_subscriptions.filter((p) => !expiredUserIds.has(p.user_id));
    db.user_devices = db.user_devices.filter((d) => !expiredUserIds.has(d.user_id));
    db.blocked_users = db.blocked_users.filter(
      (b) => !expiredUserIds.has(b.blocker_id) && !expiredUserIds.has(b.blocked_id)
    );
    const removedOwnedGroups = new Set(
      db.groups.filter((g) => expiredUserIds.has(g.owner_id)).map((g) => g.id)
    );
    db.groups = db.groups.filter((g) => !removedOwnedGroups.has(g.id));
    db.group_members = db.group_members.filter(
      (gm) => !expiredUserIds.has(gm.user_id) && !removedOwnedGroups.has(gm.group_id)
    );
    db.group_messages = db.group_messages.filter((gm) => {
      if (expiredUserIds.has(gm.sender_id) || removedOwnedGroups.has(gm.group_id)) {
        if (gm.media_storage_path) db.blobs.delete(gm.media_storage_path);
        return false;
      }
      return true;
    });
    const removedConvIds = new Set(
      db.conversations
        .filter((c) => expiredUserIds.has(c.participant_a) || expiredUserIds.has(c.participant_b))
        .map((c) => c.id)
    );
    db.conversations = db.conversations.filter((c) => !removedConvIds.has(c.id));
    db.messages = db.messages.filter((m) => {
      if (expiredUserIds.has(m.sender_id) || removedConvIds.has(m.conversation_id)) {
        if (m.media_storage_path) db.blobs.delete(m.media_storage_path);
        return false;
      }
      return true;
    });
  }

  for (const [path, res] of db.reserved_uploads.entries()) {
    if (res.expires_at <= nowMs || expiredUserIds.has(res.user_id)) {
      db.reserved_uploads.delete(path);
    }
  }

  globalRetention.__lastPurgeStats = {
    purgedMessages,
    purgedConversations,
    lastRunAt: nowIso,
  };
  return { purgedMessages, purgedConversations, purgedInactiveUsers };
}
