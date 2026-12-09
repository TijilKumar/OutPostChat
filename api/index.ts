import type { VercelRequest, VercelResponse } from '@vercel/node';
import { verifyApiRequestGate } from './_lib/security.js';
import adminAction from './_handlers/admin/action.js';
import adminTelemetry from './_handlers/admin/telemetry.js';
import authChallenge from './_handlers/auth/challenge.js';
import authLogin from './_handlers/auth/login.js';
import authLoginInit from './_handlers/auth/login-init.js';
import authLogout from './_handlers/auth/logout.js';
import authMe from './_handlers/auth/me.js';
import authRecovery from './_handlers/auth/recovery.js';
import authSignup from './_handlers/auth/signup.js';
import botAnnouncements from './_handlers/bot/announcements.js';
import callsSignal from './_handlers/calls/signal.js';
import conversationsById from './_handlers/conversations/[id].js';
import conversationsIndex from './_handlers/conversations/index.js';
import groupsById from './_handlers/groups/[id].js';
import groupsIndex from './_handlers/groups/index.js';
import groupsJoin from './_handlers/groups/join.js';
import keysPrekeys from './_handlers/keys/prekeys.js';
import mediaDownloadUrl from './_handlers/media/download-url.js';
import mediaSandboxBlob from './_handlers/media/sandbox-blob.js';
import mediaTenor from './_handlers/media/tenor.js';
import mediaTenorAsset from './_handlers/media/tenor-asset.js';
import mediaUploadUrl from './_handlers/media/upload-url.js';
import messagesById from './_handlers/messages/[id].js';
import messagesIndex from './_handlers/messages/index.js';
import profileUpdate from './_handlers/profile/update.js';
import pushSubscribe from './_handlers/push/subscribe.js';
import pushVapidKey from './_handlers/push/vapid-key.js';
import systemStatus from './_handlers/system/status.js';
import usersBlock from './_handlers/users/block.js';
import usersSearch from './_handlers/users/search.js';

type Handler = (req: VercelRequest, res: VercelResponse) => Promise<unknown> | unknown;

const STATIC_ROUTES: Record<string, Handler> = {
  'admin/action': adminAction,
  'admin/telemetry': adminTelemetry,
  'auth/challenge': authChallenge,
  'auth/login': authLogin,
  'auth/login-init': authLoginInit,
  'auth/logout': authLogout,
  'auth/me': authMe,
  'auth/recovery': authRecovery,
  'auth/signup': authSignup,
  'bot/announcements': botAnnouncements,
  'calls/signal': callsSignal,
  conversations: conversationsIndex,
  groups: groupsIndex,
  'groups/join': groupsJoin,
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
  'users/block': usersBlock,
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
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    routePath = resolveRoutePath(req);
    const allowImageDest = routePath === 'media/tenor-asset';

    if (!verifyApiRequestGate(req, { allowImageDest })) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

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
      if (resource === 'groups') {
        req.query = { ...req.query, id };
        return await groupsById(req, res);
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
