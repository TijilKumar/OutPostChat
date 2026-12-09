import os from 'node:os';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getRateLimitTelemetry } from '../../_lib/ratelimit.js';
import { getLastPurgeStats, MAX_RETENTION_HOURS, purgeExpiredData } from '../../_lib/retention.js';
import { requireBlazeAdmin } from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(404).json({ error: 'Not found' });
  }

  // Strictly returns 404 for anyone other than authenticated `blaze` SUPER_ADMIN
  const auth = await requireBlazeAdmin(req, res);
  if (!auth) return;

  await purgeExpiredData(true);
  const retentionStats = {
    maxRetentionHours: MAX_RETENTION_HOURS,
    ...getLastPurgeStats(),
  };

  const search = String(req.query.q ?? '').trim().toLowerCase();
  const mem = process.memoryUsage();
  const loadAvg = os.loadavg();

  const runtimeHealth = {
    rssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
    heapUsedMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    heapTotalMb: Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10,
    uptimeSec: Math.round(process.uptime()),
    cpuLoad1m: Math.round((loadAvg[0] ?? 0) * 100) / 100,
    nodeVersion: process.version,
    totpEnabled: Boolean(process.env.ADMIN_TOTP_SECRET),
  };

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    const [usersRes, activeSessRes, msgCountRes, settingsRes, bansRes, auditRes, groupsRes] =
      await Promise.all([
        sb
          .from('users')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
        sb
          .from('sessions')
          .select('id', { count: 'exact', head: true })
          .is('revoked_at', null)
          .gt('expires_at', new Date().toISOString()),
        sb.from('messages').select('id', { count: 'exact', head: true }),
        sb.from('system_settings').select('*').eq('id', 1).maybeSingle(),
        sb
          .from('banned_identifiers')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(50),
        sb
          .from('admin_audit_logs')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(50),
        sb
          .from('groups')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(100),
      ]);

    const allUsers = usersRes.data ?? [];
    const filteredUsers = search
      ? allUsers.filter((u) => u.username.includes(search))
      : allUsers;
    const allGroups = groupsRes.error ? [] : groupsRes.data ?? [];
    const filteredGroups = search
      ? allGroups.filter((g) => String(g.username ?? '').includes(search))
      : allGroups;

    const totalStorageBytes = allUsers.reduce(
      (acc, u) => acc + Number(u.storage_bytes_used ?? 0),
      0
    );

    return res.status(200).json({
      telemetry: {
        totalUsers: allUsers.length,
        activeSessions: activeSessRes.count ?? 0,
        totalEncryptedMessages: msgCountRes.count ?? 0,
        totalStorageBytes,
        runtimeHealth,
        rateLimit: getRateLimitTelemetry(),
        retention: retentionStats,
      },
      settings: {
        maintenanceMode: Boolean(settingsRes.data?.maintenance_mode ?? false),
        registrationOpen: Boolean(settingsRes.data?.registration_open ?? true),
        broadcastBanner: String(settingsRes.data?.broadcast_banner ?? ''),
      },
      users: filteredUsers.map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        role: u.role,
        isBanned: u.is_banned,
        isVerified: Boolean((u as { is_verified?: boolean }).is_verified),
        banReason: u.ban_reason,
        storageBytesUsed: Number(u.storage_bytes_used ?? 0),
        lastSeenAt: u.last_seen_at,
        createdAt: u.created_at,
      })),
      groups: filteredGroups.map((g) => ({
        id: g.id,
        username: g.username,
        name: g.name,
        isVerified: Boolean((g as { is_verified?: boolean }).is_verified),
        createdAt: g.created_at,
      })),
      bans: (bansRes.data ?? []).map((b) => ({
        id: b.id,
        kind: b.kind,
        value: b.value,
        reason: b.reason,
        createdAt: b.created_at,
      })),
      auditLogs: (auditRes.data ?? []).map((a) => ({
        id: a.id,
        action: a.action,
        targetUsername: a.target_username,
        metadata: a.metadata,
        createdAt: a.created_at,
      })),
    });
  }

  // Sandbox
  const db = getSandboxDb();
  const activeSessions = db.sessions.filter(
    (s) => !s.revoked_at && new Date(s.expires_at).getTime() > Date.now()
  ).length;
  const filteredUsers = search
    ? db.users.filter((u) => u.username.includes(search))
    : db.users;
  const totalStorageBytes = db.users.reduce((acc, u) => acc + u.storage_bytes_used, 0);

  return res.status(200).json({
    telemetry: {
      totalUsers: db.users.length,
      activeSessions,
      totalEncryptedMessages: db.messages.length,
      totalStorageBytes,
      runtimeHealth,
      rateLimit: getRateLimitTelemetry(),
      retention: retentionStats,
    },
    settings: {
      maintenanceMode: db.system_settings.maintenance_mode,
      registrationOpen: db.system_settings.registration_open,
      broadcastBanner: db.system_settings.broadcast_banner,
    },
    users: filteredUsers.map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      role: u.role,
      isBanned: u.is_banned,
      isVerified: Boolean(u.is_verified),
      banReason: u.ban_reason,
      storageBytesUsed: u.storage_bytes_used,
      lastSeenAt: u.last_seen_at,
      createdAt: u.created_at,
    })),
    groups: (search ? db.groups.filter((g) => g.username.includes(search)) : db.groups).map((g) => ({
      id: g.id,
      username: g.username,
      name: g.name,
      isVerified: Boolean(g.is_verified),
      createdAt: g.created_at,
    })),
    bans: db.banned_identifiers.map((b) => ({
      id: b.id,
      kind: b.kind,
      value: b.value,
      reason: b.reason,
      createdAt: b.created_at,
    })),
    auditLogs: db.admin_audit_logs
      .slice()
      .reverse()
      .slice(0, 50)
      .map((a) => ({
        id: a.id,
        action: a.action,
        targetUsername: a.target_username,
        metadata: a.metadata,
        createdAt: a.created_at,
      })),
  });
}
