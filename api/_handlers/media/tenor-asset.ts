import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateRequest } from '../../_lib/security.js';

const ALLOWED_MEDIA_HOSTS = new Set([
  'media.tenor.com',
  'c.tenor.com',
  'media1.tenor.com',
  'static.klipy.com',
  'media.giphy.com',
  'media0.giphy.com',
  'media1.giphy.com',
  'media2.giphy.com',
  'media3.giphy.com',
  'media4.giphy.com',
  'i.giphy.com',
  'fonts.gstatic.com',
]);

/**
 * Privacy-preserving GIF & Sticker asset proxy:
 * - Prevents third-party CDNs from learning user IP addresses
 * - Keeps CSP img-src strictly `'self'`
 * - Strictly allowlisted to verified GIF/Sticker CDNs (zero SSRF)
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await authenticateRequest(req, { allowImageDest: true });
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const rawUrl = String(req.query.url ?? '');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }

  if (parsed.protocol !== 'https:' || !ALLOWED_MEDIA_HOSTS.has(parsed.hostname)) {
    return res.status(403).json({ error: 'Host not permitted' });
  }
  if (
    parsed.hostname === 'fonts.gstatic.com' &&
    !parsed.pathname.startsWith('/s/e/notoemoji/')
  ) {
    return res.status(403).json({ error: 'Path not permitted' });
  }

  try {
    const upstream = await fetch(parsed.toString(), { redirect: 'error' });
    if (!upstream.ok) {
      return res.status(404).json({ error: 'Asset not found' });
    }
    const contentType = upstream.headers.get('content-type') ?? 'image/webp';
    if (!contentType.startsWith('image/')) {
      return res.status(415).json({ error: 'Unsupported media type' });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.byteLength > 8 * 1024 * 1024) {
      return res.status(413).json({ error: 'Asset too large' });
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    return res.status(200).send(buf);
  } catch {
    return res.status(502).json({ error: 'Proxy fetch failed' });
  }
}
