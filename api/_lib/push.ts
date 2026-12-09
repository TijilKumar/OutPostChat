import * as webpushNs from 'web-push';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from './supabase.js';

const wp = ((webpushNs as unknown as { default?: typeof webpushNs }).default ??
  webpushNs) as unknown as {
  generateVAPIDKeys: () => { publicKey: string; privateKey: string };
  setVapidDetails: (subject: string, publicKey: string, privateKey: string) => void;
  sendNotification: (
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload: string,
    options?: { TTL?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high' }
  ) => Promise<unknown>;
};

const globalVapid = globalThis as unknown as {
  __devVapidKeys?: { publicKey: string; privateKey: string };
};

export function getVapidConfig(): {
  publicKey: string;
  privateKey: string;
  subject: string;
} | null {
  const pub = process.env.VAPID_PUBLIC_KEY?.trim();
  const priv = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:admin@outpostchat.local';

  if (pub && priv) {
    return { publicKey: pub, privateKey: priv, subject };
  }
  if (process.env.NODE_ENV === 'production') {
    return null;
  }
  if (!globalVapid.__devVapidKeys) {
    globalVapid.__devVapidKeys = wp.generateVAPIDKeys();
  }
  return {
    publicKey: globalVapid.__devVapidKeys.publicKey,
    privateKey: globalVapid.__devVapidKeys.privateKey,
    subject,
  };
}

export interface PrivacyPushPayload {
  type: 'message' | 'call';
  senderDisplayName: string;
  conversationId: string;
  callId?: string;
  silent?: boolean;
}

/**
 * Dispatches a privacy-safe Web Push notification (zero plaintext)
 * to all registered browsers/PWAs for `targetUserId`.
 */
export async function sendPrivacySafePush(
  targetUserId: string,
  payload: PrivacyPushPayload
): Promise<void> {
  const cfg = getVapidConfig();
  if (!cfg) return;

  wp.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
  const bodyStr = JSON.stringify(payload);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: subs } = await sb
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth')
      .eq('user_id', targetUserId);

    if (!subs || subs.length === 0) return;

    await Promise.all(
      subs.map(async (sub) => {
        try {
          await wp.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            bodyStr,
            {
              TTL: payload.type === 'call' ? 45 : 3600,
              urgency: payload.type === 'call' ? 'high' : payload.silent ? 'very-low' : 'normal',
            }
          );
        } catch (err: unknown) {
          const status = (err as { statusCode?: number })?.statusCode;
          if (status === 404 || status === 410) {
            await sb.from('push_subscriptions').delete().eq('id', sub.id);
          }
        }
      })
    );
    return;
  }

  const db = getSandboxDb();
  const subs = db.push_subscriptions.filter((s) => s.user_id === targetUserId);
  if (subs.length === 0) return;

  await Promise.all(
    subs.map(async (sub) => {
      try {
        await wp.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          bodyStr,
          {
            TTL: payload.type === 'call' ? 45 : 3600,
            urgency: payload.type === 'call' ? 'high' : payload.silent ? 'very-low' : 'normal',
          }
        );
      } catch (err: unknown) {
        const status = (err as { statusCode?: number })?.statusCode;
        if (status === 404 || status === 410) {
          db.push_subscriptions = db.push_subscriptions.filter((x) => x.id !== sub.id);
        }
      }
    })
  );
}
