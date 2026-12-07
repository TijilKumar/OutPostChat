import type { VercelRequest, VercelResponse } from '@vercel/node';
import adminAction from './_handlers/admin/action';
import adminTelemetry from './_handlers/admin/telemetry';
import authChallenge from './_handlers/auth/challenge';
import authLogin from './_handlers/auth/login';
import authLoginInit from './_handlers/auth/login-init';
import authLogout from './_handlers/auth/logout';
import authMe from './_handlers/auth/me';
import authSignup from './_handlers/auth/signup';
import botAnnouncements from './_handlers/bot/announcements';
import callsSignal from './_handlers/calls/signal';
import conversationsById from './_handlers/conversations/[id]';
import conversationsIndex from './_handlers/conversations/index';
import keysPrekeys from './_handlers/keys/prekeys';
import mediaDownloadUrl from './_handlers/media/download-url';
import mediaSandboxBlob from './_handlers/media/sandbox-blob';
import mediaTenor from './_handlers/media/tenor';
import mediaTenorAsset from './_handlers/media/tenor-asset';
import mediaUploadUrl from './_handlers/media/upload-url';
import messagesById from './_handlers/messages/[id]';
import messagesIndex from './_handlers/messages/index';
import profileUpdate from './_handlers/profile/update';
import pushSubscribe from './_handlers/push/subscribe';
import pushVapidKey from './_handlers/push/vapid-key';
import systemStatus from './_handlers/system/status';
import usersSearch from './_handlers/users/search';

type Handler = (req: VercelRequest, res: VercelResponse) => Promise<unknown> | unknown;

const STATIC_ROUTES: Record<string, Handler> = {
  'admin/action': adminAction,
  'admin/telemetry': adminTelemetry,
  'auth/challenge': authChallenge,
  'auth/login': authLogin,
  'auth/login-init': authLoginInit,
  'auth/logout': authLogout,
  'auth/me': authMe,
  'auth/signup': authSignup,
  'bot/announcements': botAnnouncements,
  'calls/signal': callsSignal,
  conversations: conversationsIndex,
  'keys/prekeys': keysPrekeys,
  'media/download-url': mediaDownloadUrl,
  'media/sandbox-blob': mediaSandboxBlob,
  'media/tenor': mediaTenor,
  'media/tenor-asset': mediaTenorAsset,
  'media/upload-url': mediaUploadUrl,
  messages: messagesIndex,
  'profile/update': profileUpdate,
  'push/subscribe': pushSubscribe,
  'push/vapid-key': pushVapidKey,
  'system/status': systemStatus,
  'users/search': usersSearch,
};

function resolveRoutePath(req: VercelRequest): string {
  const qPath = req.query?.__path;
  if (typeof qPath === 'string' && qPath.length > 0) {
    return qPath.replace(/^\/+|\/+$/g, '');
  }
  if (Array.isArray(qPath) && qPath.length > 0) {
    return qPath.join('/').replace(/^\/+|\/+$/g, '');
  }
  const rawUrl = (req.url ?? '').split('?')[0];
  return rawUrl.replace(/^\/api\/?/, '').replace(/^\/+|\/+$/g, '');
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  let routePath = '';
  try {
    routePath = resolveRoutePath(req);

    if (req.query && '__path' in req.query) {
      delete req.query.__path;
    }

    const staticHandler = STATIC_ROUTES[routePath];
    if (staticHandler) {
      return await staticHandler(req, res);
    }

    const segments = routePath.split('/').filter(Boolean);
    if (segments.length === 2) {
      const [resource, id] = segments;
      if (resource === 'conversations') {
        req.query = { ...req.query, id };
        return await conversationsById(req, res);
      }
      if (resource === 'messages') {
        req.query = { ...req.query, id };
        return await messagesById(req, res);
      }
    }

    return res.status(404).json({ error: 'Not found' });
  } catch (err) {
    console.error('[api/index]', routePath, err);
    if (!res.headersSent) {
      const msg =
        err instanceof Error ? err.message : 'Internal server error';
      return res.status(500).json({ error: msg });
    }
  }
}
