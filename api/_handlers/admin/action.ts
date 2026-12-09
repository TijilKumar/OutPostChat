import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { computeServerSrpProofs } from '../../../src/lib/srp.js';
import {
  banUserIpAndDevices,
  clearAutoBannedUserIdentifiers,
} from '../../_lib/deviceGuard.js';
import { sendPrivacySafePush } from '../../_lib/push.js';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { MAX_RETENTION_MS } from '../../_lib/retention.js';
import {
  openAndConsumeSrpSession,
  requireBlazeAdmin,
  verifyBase32Totp,
  verifyCsrfAndOrigin,
} from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const reauthSrpSchema = z
  .object({
    A: z.string().regex(/^[0-9a-f]{768}$/i),
    M1: z.string().regex(/^[0-9a-f]{64}$/i),
    srpSessionToken: z.string().min(40).max(8192),
  })
  .strict();

const adminActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('ban_user'),
    targetUsername: z.string().trim().toLowerCase().min(3).max(24),
    reason: z.string().trim().max(200).optional(),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('unban_user'),
    targetUsername: z.string().trim().toLowerCase().min(3).max(24),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('force_logout'),
    targetUsername: z.string().trim().toLowerCase().min(3).max(24),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('ban_ip_hash'),
    ipHash: z.string().trim().regex(/^[a-f0-9]{64}$/i, 'Invalid SHA/HMAC IP hash'),
    reason: z.string().trim().max(200).optional(),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('unban_identifier'),
    banId: z.string().uuid(),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('update_settings'),
    maintenanceMode: z.boolean().optional(),
    registrationOpen: z.boolean().optional(),
    broadcastBanner: z.string().max(280).optional(),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('send_bot_announcement'),
    text: z.string().trim().min(1).max(1000),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
  z.object({
    action: z.literal('set_verified_badge'),
    targetUsername: z
      .string()
      .trim()
      .toLowerCase()
      .transform((v) => v.replace(/^@/, ''))
      .pipe(z.string().regex(/^[a-z0-9_]{3,24}$/, 'Invalid @username')),
    verified: z.boolean(),
    reauthSrp: reauthSrpSchema,
    totpCode: z.string().optional(),
  }),
]);

async function verifyBlazeSrpReauth(reauthSrp: z.infer<typeof reauthSrpSchema>): Promise<boolean> {
  const AHex = reauthSrp.A.toLowerCase();
  const M1Hex = reauthSrp.M1.toLowerCase();
  const srpSession = await openAndConsumeSrpSession(reauthSrp.srpSessionToken, 'blaze', AHex);
  if (!srpSession) return false;
  try {
    const proofs = await computeServerSrpProofs({
      username: 'blaze',
      srpSaltHex: srpSession.srpSalt,
      srpVerifierHex: srpSession.srpVerifier,
      AHex: srpSession.AHex,
      bHex: srpSession.bHex,
      BHex: srpSession.BHex,
    });
    return crypto.timingSafeEqual(
      Buffer.from(M1Hex, 'hex'),
      Buffer.from(proofs.M1Hex, 'hex')
    );
  } catch {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(404).json({ error: 'Not found' });
  }

  // Strictly returns 404 for anyone other than `blaze`
  const auth = await requireBlazeAdmin(req, res);
  if (!auth) return;

  if (!verifyCsrfAndOrigin(req)) {
    return res.status(403).json({ error: 'Invalid CSRF token or origin' });
  }

  const rl = await checkRateLimit('admin', auth.user.id);
  if (!rl.success) {
    return res.status(429).json({ error: 'Admin action rate limit exceeded' });
  }

  const parsed = adminActionSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid admin action' });
  }

  const body = parsed.data;

  // Verify TOTP if configured
  if (process.env.ADMIN_TOTP_SECRET) {
    if (!body.totpCode || !verifyBase32Totp(process.env.ADMIN_TOTP_SECRET, body.totpCode)) {
      return res.status(401).json({ error: 'Invalid or missing TOTP 2FA code' });
    }
  }

  const now = new Date().toISOString();
  const reauthOk = await verifyBlazeSrpReauth(body.reauthSrp);
  if (!reauthOk) {
    return res.status(401).json({ error: 'SRP re-authentication failed or challenge expired' });
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    let targetUsername: string | null = null;
    const metadata: Record<string, unknown> = {};

    if (body.action === 'ban_user' || body.action === 'unban_user') {
      if (body.targetUsername === 'blaze') {
        return res.status(400).json({ error: 'Cannot ban SUPER_ADMIN blaze' });
      }
      targetUsername = body.targetUsername;
      const isBan = body.action === 'ban_user';
      const reason = body.action === 'ban_user' ? body.reason ?? 'Policy violation' : null;
      await sb
        .from('users')
        .update({ is_banned: isBan, ban_reason: reason })
        .eq('username', targetUsername);

      if (isBan) {
        const { data: targetUser } = await sb
          .from('users')
          .select('id')
          .eq('username', targetUsername)
          .maybeSingle();
        if (targetUser) {
          await sb
            .from('sessions')
            .update({ revoked_at: now })
            .eq('user_id', targetUser.id)
            .is('revoked_at', null);
          const banStats = await banUserIpAndDevices({
            targetUserId: targetUser.id,
            targetUsername,
            reason: reason ?? 'Policy violation',
            adminId: auth.user.id,
          });
          metadata.ipCount = banStats.ipCount;
          metadata.deviceCount = banStats.deviceCount;
        }
      } else {
        await clearAutoBannedUserIdentifiers(targetUsername);
      }
      metadata.reason = reason;
    } else if (body.action === 'force_logout') {
      targetUsername = body.targetUsername;
      const { data: targetUser } = await sb
        .from('users')
        .select('id')
        .eq('username', targetUsername)
        .maybeSingle();
      if (targetUser) {
        await sb
          .from('sessions')
          .update({ revoked_at: now })
          .eq('user_id', targetUser.id)
          .is('revoked_at', null);
      }
    } else if (body.action === 'ban_ip_hash') {
      await sb.from('banned_identifiers').upsert(
        {
          kind: 'ip_hash',
          value: body.ipHash,
          reason: body.reason ?? 'Admin IP ban',
          created_by: auth.user.id,
        },
        { onConflict: 'kind,value' }
      );
      metadata.ipHash = body.ipHash;
    } else if (body.action === 'unban_identifier') {
      await sb.from('banned_identifiers').delete().eq('id', body.banId);
      metadata.banId = body.banId;
    } else if (body.action === 'update_settings') {
      const updates: Record<string, unknown> = { updated_by: auth.user.id, updated_at: now };
      if (body.maintenanceMode !== undefined) updates.maintenance_mode = body.maintenanceMode;
      if (body.registrationOpen !== undefined) updates.registration_open = body.registrationOpen;
      if (body.broadcastBanner !== undefined) updates.broadcast_banner = body.broadcastBanner;
      await sb.from('system_settings').update(updates).eq('id', 1);
      if (body.broadcastBanner && body.broadcastBanner.trim()) {
        await sb.from('bot_announcements').insert({
          text: body.broadcastBanner.trim(),
          created_by: auth.user.id,
          expires_at: new Date(Date.now() + MAX_RETENTION_MS).toISOString(),
        });
      }
      Object.assign(metadata, updates);
    } else if (body.action === 'send_bot_announcement') {
      const expiresAt = new Date(Date.now() + MAX_RETENTION_MS).toISOString();
      await sb.from('bot_announcements').insert({
        text: body.text,
        created_by: auth.user.id,
        expires_at: expiresAt,
      });
      const { data: userRows } = await sb.from('users').select('id').eq('is_banned', false);
      for (const u of userRows ?? []) {
        void sendPrivacySafePush(u.id, {
          type: 'message',
          senderDisplayName: 'OutPostChat',
          conversationId: 'outpostchat-bot',
        });
      }
      metadata.textLength = body.text.length;
    } else if (body.action === 'set_verified_badge') {
      targetUsername = body.targetUsername;
      if (targetUsername === 'blaze' || targetUsername === 'outpostchat') {
        return res.status(400).json({ error: 'Official @blaze and @outpostchat badges are permanent' });
      }
      const [{ data: uMatch }, { data: gMatch }] = await Promise.all([
        sb.from('users').select('id, username').eq('username', targetUsername).maybeSingle(),
        sb.from('groups').select('id, username').eq('username', targetUsername).maybeSingle(),
      ]);
      if (uMatch) {
        const { error: uErr } = await sb
          .from('users')
          .update({ is_verified: body.verified })
          .eq('id', uMatch.id);
        if (uErr) {
          return res.status(503).json({
            error: 'Run the Section 17 Supabase SQL migration (is_verified column) first.',
          });
        }
        metadata.targetType = 'user';
        metadata.verified = body.verified;
      } else if (gMatch) {
        const { error: gErr } = await sb
          .from('groups')
          .update({ is_verified: body.verified })
          .eq('id', gMatch.id);
        if (gErr) {
          return res.status(503).json({
            error: 'Run the Section 17 Supabase SQL migration (is_verified column) first.',
          });
        }
        metadata.targetType = 'group';
        metadata.verified = body.verified;
      } else {
        return res.status(404).json({ error: `No user or group found for @${targetUsername}` });
      }
    }

    await sb.from('admin_audit_logs').insert({
      admin_id: auth.user.id,
      action: body.action,
      target_username: targetUsername,
      metadata,
    });

    return res.status(200).json({ ok: true });
  }

  // Sandbox
  const db = getSandboxDb();
  const adminRow = db.users.find((u) => u.id === auth.user.id);
  if (!adminRow) {
    return res.status(401).json({ error: 'Re-authentication failed' });
  }

  let targetUsername: string | null = null;
  const metadata: Record<string, unknown> = {};

  if (body.action === 'ban_user' || body.action === 'unban_user') {
    if (body.targetUsername === 'blaze') {
      return res.status(400).json({ error: 'Cannot ban SUPER_ADMIN blaze' });
    }
    targetUsername = body.targetUsername;
    const target = db.users.find((u) => u.username === targetUsername);
    if (target) {
      target.is_banned = body.action === 'ban_user';
      target.ban_reason = body.action === 'ban_user' ? body.reason ?? 'Policy violation' : null;
      if (target.is_banned) {
        db.sessions.forEach((s) => {
          if (s.user_id === target.id && !s.revoked_at) s.revoked_at = now;
        });
        const banStats = await banUserIpAndDevices({
          targetUserId: target.id,
          targetUsername,
          reason: target.ban_reason ?? 'Policy violation',
          adminId: auth.user.id,
        });
        metadata.ipCount = banStats.ipCount;
        metadata.deviceCount = banStats.deviceCount;
      } else {
        await clearAutoBannedUserIdentifiers(targetUsername);
      }
    }
    metadata.reason = body.action === 'ban_user' ? body.reason ?? 'Policy violation' : null;
  } else if (body.action === 'force_logout') {
    targetUsername = body.targetUsername;
    const target = db.users.find((u) => u.username === targetUsername);
    if (target) {
      db.sessions.forEach((s) => {
        if (s.user_id === target.id && !s.revoked_at) s.revoked_at = now;
      });
    }
  } else if (body.action === 'ban_ip_hash') {
    if (!db.banned_identifiers.some((b) => b.kind === 'ip_hash' && b.value === body.ipHash)) {
      db.banned_identifiers.push({
        id: crypto.randomUUID(),
        kind: 'ip_hash',
        value: body.ipHash,
        reason: body.reason ?? 'Admin IP ban',
        created_by: auth.user.id,
        created_at: now,
      });
    }
    metadata.ipHash = body.ipHash;
  } else if (body.action === 'unban_identifier') {
    db.banned_identifiers = db.banned_identifiers.filter((b) => b.id !== body.banId);
    metadata.banId = body.banId;
  } else if (body.action === 'update_settings') {
    if (body.maintenanceMode !== undefined) db.system_settings.maintenance_mode = body.maintenanceMode;
    if (body.registrationOpen !== undefined) db.system_settings.registration_open = body.registrationOpen;
    if (body.broadcastBanner !== undefined) db.system_settings.broadcast_banner = body.broadcastBanner;
    db.system_settings.updated_by = auth.user.id;
    db.system_settings.updated_at = now;
    if (body.broadcastBanner && body.broadcastBanner.trim()) {
      db.bot_announcements.push({
        id: crypto.randomUUID(),
        text: body.broadcastBanner.trim(),
        created_by: auth.user.id,
        expires_at: new Date(Date.now() + MAX_RETENTION_MS).toISOString(),
        created_at: now,
      });
    }
    Object.assign(metadata, {
      maintenanceMode: db.system_settings.maintenance_mode,
      registrationOpen: db.system_settings.registration_open,
      broadcastBanner: db.system_settings.broadcast_banner,
    });
  } else if (body.action === 'send_bot_announcement') {
    db.bot_announcements.push({
      id: crypto.randomUUID(),
      text: body.text,
      created_by: auth.user.id,
      expires_at: new Date(Date.now() + MAX_RETENTION_MS).toISOString(),
      created_at: now,
    });
    for (const u of db.users.filter((x) => !x.is_banned)) {
      void sendPrivacySafePush(u.id, {
        type: 'message',
        senderDisplayName: 'OutPostChat',
        conversationId: 'outpostchat-bot',
      });
    }
    metadata.textLength = body.text.length;
  } else if (body.action === 'set_verified_badge') {
    targetUsername = body.targetUsername;
    if (targetUsername === 'blaze' || targetUsername === 'outpostchat') {
      return res.status(400).json({ error: 'Official @blaze and @outpostchat badges are permanent' });
    }
    const uMatch = db.users.find((u) => u.username === targetUsername);
    const gMatch = db.groups.find((g) => g.username === targetUsername);
    if (uMatch) {
      uMatch.is_verified = body.verified;
      metadata.targetType = 'user';
      metadata.verified = body.verified;
    } else if (gMatch) {
      gMatch.is_verified = body.verified;
      metadata.targetType = 'group';
      metadata.verified = body.verified;
    } else {
      return res.status(404).json({ error: `No user or group found for @${targetUsername}` });
    }
  }

  db.admin_audit_logs.push({
    id: crypto.randomUUID(),
    admin_id: auth.user.id,
    action: body.action,
    target_username: targetUsername,
    metadata,
    created_at: now,
  });

  return res.status(200).json({ ok: true });
}
