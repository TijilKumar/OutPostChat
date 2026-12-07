import { apiFetch } from './api';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export async function registerServiceWorkerAndPush(
  requestPermission: boolean
): Promise<{ enabled: boolean; reason?: string }> {
  if (!isPushSupported()) {
    return { enabled: false, reason: 'Push notifications are not supported on this browser' };
  }

  let perm = Notification.permission;
  if (perm === 'default' && requestPermission) {
    perm = await Notification.requestPermission();
  }
  if (perm !== 'granted') {
    return {
      enabled: false,
      reason:
        perm === 'denied'
          ? 'Notifications blocked in browser settings'
          : 'Notification permission not granted yet',
    };
  }

  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;

    const vapid = await apiFetch<{ enabled: boolean; publicKey: string | null }>(
      '/api/push/vapid-key'
    );
    if (!vapid.enabled || !vapid.publicKey) {
      return { enabled: true, reason: 'In-app notifications active (VAPID keys unset on server)' };
    }

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const appServerKey = urlBase64ToUint8Array(vapid.publicKey);
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: new Uint8Array(appServerKey).buffer,
      });
    }

    const json = sub.toJSON();
    if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
      await apiFetch('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: {
            p256dh: json.keys.p256dh,
            auth: json.keys.auth,
          },
        }),
      });
    }

    return { enabled: true };
  } catch (err) {
    return {
      enabled: false,
      reason:
        err instanceof Error
          ? err.message
          : 'Background Service Worker requires trusted HTTPS (e.g. Vercel deployment)',
    };
  }
}

export async function unsubscribePush(): Promise<void> {
  if (!isPushSupported()) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await apiFetch('/api/push/subscribe', {
        method: 'DELETE',
        body: JSON.stringify({ endpoint: sub.endpoint }),
      }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
  } catch {
    // Ignore
  }
}
