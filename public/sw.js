/* OutPostChat Service Worker — Background Privacy-Safe Web Push */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let data = {};
  try {
    data = event.data.json();
  } catch {
    data = { type: 'message', title: 'OutPostChat', body: 'New encrypted notification' };
  }

  const isCall = data.type === 'call';
  const title = isCall
    ? `Incoming Encrypted Call • ${data.senderDisplayName || 'OutPostChat'}`
    : data.senderDisplayName || 'OutPostChat';

  const body = isCall
    ? 'Tap to answer end-to-end encrypted voice call'
    : 'New encrypted message';

  const options = {
    body,
    icon: '/logo.png',
    badge: '/logo.png',
    tag: isCall ? `outpost-call-${data.callId || 'live'}` : `outpost-msg-${data.conversationId || 'chat'}`,
    renotify: !data.silent,
    silent: Boolean(data.silent),
    requireInteraction: isCall,
    vibrate: data.silent ? [] : isCall ? [350, 150, 350, 150, 350] : [180, 80, 180],
    data: {
      url: '/',
      type: data.type || 'message',
      conversationId: data.conversationId || null,
      callId: data.callId || null,
    },
    actions: isCall
      ? [
          { action: 'open', title: 'Open & Answer' },
        ]
      : [],
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
