import type { VercelRequest, VercelResponse } from '@vercel/node';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import { authenticateRequest } from '../../_lib/security.js';

export interface TenorMediaItem {
  id: string;
  title: string;
  previewUrl: string;
  mediaUrl: string;
  width: number;
  height: number;
  kind: 'gif' | 'sticker';
}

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

function toProxyUrl(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:' && ALLOWED_MEDIA_HOSTS.has(u.hostname)) {
      return `/api/media/tenor-asset?url=${encodeURIComponent(u.toString())}`;
    }
  } catch {
    // Ignore
  }
  return '';
}

// Zero-API-Key Animated Emoji Stickers & Reactions via Google Noto Animated Emoji CDN
const NOTO_ANIMATED_CATALOG: Array<{ code: string; title: string; tags: string }> = [
  { code: '1f525', title: 'Fire', tags: 'fire lit hot burn flame' },
  { code: '2764_fe0f', title: 'Heart', tags: 'heart love red' },
  { code: '1f602', title: 'Laughing', tags: 'laugh lol haha joy tears funny' },
  { code: '1f60d', title: 'Heart Eyes', tags: 'love heart eyes crush' },
  { code: '1f973', title: 'Party', tags: 'party celebrate birthday congrats' },
  { code: '1f92f', title: 'Mind Blown', tags: 'mind blown wow shocked' },
  { code: '1f60e', title: 'Cool', tags: 'cool sunglasses swag chill' },
  { code: '1f914', title: 'Thinking', tags: 'think hmm question' },
  { code: '1f44d', title: 'Thumbs Up', tags: 'ok yes good like approve' },
  { code: '1f44f', title: 'Clap', tags: 'clap bravo applause' },
  { code: '1f64f', title: 'Please Thanks', tags: 'please thanks pray namaste' },
  { code: '1f480', title: 'Skull', tags: 'skull dead rip lol' },
  { code: '1f47b', title: 'Ghost', tags: 'ghost spooky stealth anonymous' },
  { code: '1f680', title: 'Rocket', tags: 'rocket launch moon ship' },
  { code: '26a1', title: 'Lightning', tags: 'fast zap bolt energy' },
  { code: '1f389', title: 'Confetti', tags: 'party hooray congrats' },
  { code: '1f4af', title: '100', tags: '100 real facts agree' },
  { code: '1f440', title: 'Eyes', tags: 'eyes look watching sus' },
  { code: '1fae1', title: 'Salute', tags: 'salute roger yes sir respect' },
  { code: '1f62d', title: 'Crying', tags: 'cry sad sob' },
  { code: '1f621', title: 'Angry', tags: 'angry mad rage' },
  { code: '1f976', title: 'Cold', tags: 'cold freeze ice brr' },
  { code: '1f921', title: 'Clown', tags: 'clown joke funny' },
  { code: '1f91d', title: 'Handshake', tags: 'deal handshake agree' },
  { code: '1faf6', title: 'Heart Hands', tags: 'love thanks heart hands' },
  { code: '2728', title: 'Sparkles', tags: 'sparkles magic shine' },
  { code: '1f494', title: 'Broken Heart', tags: 'broken heart sad' },
  { code: '1f648', title: 'See No Evil', tags: 'monkey shy hide oops' },
];

function getZeroKeyNotoItems(kind: 'gif' | 'sticker', q: string): TenorMediaItem[] {
  const lower = q.toLowerCase();
  const filtered = lower
    ? NOTO_ANIMATED_CATALOG.filter(
        (item) =>
          item.title.toLowerCase().includes(lower) || item.tags.includes(lower)
      )
    : NOTO_ANIMATED_CATALOG;

  return filtered.map((item) => {
    const rawUrl = `https://fonts.gstatic.com/s/e/notoemoji/latest/${item.code}/512.webp`;
    const proxied = toProxyUrl(rawUrl);
    return {
      id: `noto-${item.code}`,
      title: item.title,
      previewUrl: proxied,
      mediaUrl: proxied,
      width: 200,
      height: 200,
      kind,
    };
  });
}

interface KlipyResultItem {
  id?: string | number;
  slug?: string;
  title?: string;
  file?: Record<string, Record<string, { url?: string; width?: number; height?: number }>>;
  files?: Record<string, Record<string, string>>;
}

async function fetchFromKlipy(
  apiKey: string,
  kind: 'gif' | 'sticker',
  q: string,
  customerId: string
): Promise<TenorMediaItem[]> {
  const resource = kind === 'sticker' ? 'stickers' : 'gifs';
  const endpoint = q
    ? `https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/${resource}/search`
    : `https://api.klipy.com/api/v1/${encodeURIComponent(apiKey)}/${resource}/trending`;

  const params = new URLSearchParams({
    page: '1',
    per_page: '24',
    customer_id: customerId,
    locale: 'en',
  });
  if (q) params.set('q', q);

  const resp = await fetch(`${endpoint}?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });
  if (!resp.ok) return [];

  const json = (await resp.json()) as {
    data?: { data?: KlipyResultItem[] };
  };
  const rows = json.data?.data ?? [];

  return rows
    .map((r, idx): TenorMediaItem | null => {
      const sm = r.files?.sm ?? {};
      const md = r.files?.md ?? {};
      const hd = r.files?.hd ?? {};
      const fileSm = r.file?.sm ?? {};
      const fileHd = r.file?.hd ?? {};

      const previewRaw =
        sm.webp || sm.gif || md.webp || md.gif || fileSm.webp?.url || fileSm.gif?.url;
      const fullRaw =
        md.webp || md.gif || hd.webp || hd.gif || fileHd.webp?.url || fileHd.gif?.url;

      const previewUrl = toProxyUrl(previewRaw);
      const mediaUrl = toProxyUrl(fullRaw);
      if (!previewUrl || !mediaUrl) return null;

      return {
        id: String(r.id ?? r.slug ?? idx),
        title: r.title || r.slug || (kind === 'sticker' ? 'Sticker' : 'GIF'),
        previewUrl,
        mediaUrl,
        width: 240,
        height: 240,
        kind,
      };
    })
    .filter((x): x is TenorMediaItem => Boolean(x));
}

async function fetchFromGiphy(
  apiKey: string,
  kind: 'gif' | 'sticker',
  q: string
): Promise<TenorMediaItem[]> {
  const resource = kind === 'sticker' ? 'stickers' : 'gifs';
  const endpoint = q
    ? `https://api.giphy.com/v1/${resource}/search`
    : `https://api.giphy.com/v1/${resource}/trending`;
  const params = new URLSearchParams({
    api_key: apiKey,
    limit: '24',
    rating: 'pg-13',
  });
  if (q) params.set('q', q);

  const resp = await fetch(`${endpoint}?${params.toString()}`);
  if (!resp.ok) return [];
  const json = (await resp.json()) as {
    data?: Array<{
      id: string;
      title?: string;
      images?: Record<string, { url?: string; webp?: string; width?: string; height?: string }>;
    }>;
  };
  return (json.data ?? [])
    .map((r): TenorMediaItem | null => {
      const preview = r.images?.fixed_width_small ?? r.images?.fixed_width;
      const full = r.images?.fixed_width ?? r.images?.downsized;
      const previewUrl = toProxyUrl(preview?.webp || preview?.url);
      const mediaUrl = toProxyUrl(full?.webp || full?.url);
      if (!previewUrl || !mediaUrl) return null;
      return {
        id: r.id,
        title: r.title || (kind === 'sticker' ? 'Sticker' : 'GIF'),
        previewUrl,
        mediaUrl,
        width: Number(full?.width ?? 220),
        height: Number(full?.height ?? 220),
        kind,
      };
    })
    .filter((x): x is TenorMediaItem => Boolean(x));
}

async function fetchFromTenor(
  apiKey: string,
  kind: 'gif' | 'sticker',
  q: string
): Promise<TenorMediaItem[]> {
  const endpoint = q
    ? 'https://tenor.googleapis.com/v2/search'
    : 'https://tenor.googleapis.com/v2/featured';

  const params = new URLSearchParams({
    key: apiKey,
    client_key: 'outpostchat',
    limit: '24',
    media_filter:
      kind === 'sticker'
        ? 'webp_transparent,tinywebp_transparent,gif,tinygif'
        : 'tinygif,gif',
    contentfilter: 'medium',
  });
  if (q) params.set('q', q);
  if (kind === 'sticker') params.set('searchfilter', 'sticker');

  const resp = await fetch(`${endpoint}?${params.toString()}`);
  if (!resp.ok) return [];

  const data = (await resp.json()) as {
    results?: Array<{
      id: string;
      title?: string;
      content_description?: string;
      media_formats?: Record<string, { url: string; dims?: [number, number] }>;
    }>;
  };

  return (data.results ?? [])
    .map((r): TenorMediaItem | null => {
      const mf = r.media_formats ?? {};
      const preview =
        mf.tinywebp_transparent ?? mf.tinygif ?? mf.webp_transparent ?? mf.gif;
      const full =
        mf.webp_transparent ?? mf.gif ?? mf.tinywebp_transparent ?? mf.tinygif;
      const previewUrl = toProxyUrl(preview?.url);
      const mediaUrl = toProxyUrl(full?.url);
      if (!previewUrl || !mediaUrl) return null;
      return {
        id: r.id,
        title: r.content_description || r.title || (kind === 'sticker' ? 'Sticker' : 'GIF'),
        previewUrl,
        mediaUrl,
        width: full?.dims?.[0] ?? 220,
        height: full?.dims?.[1] ?? 220,
        kind,
      };
    })
    .filter((x): x is TenorMediaItem => Boolean(x));
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const rl = await checkRateLimit('search', `gif:${auth.user.id}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Media search rate limit exceeded' });
  }

  const kind = req.query.kind === 'sticker' ? 'sticker' : 'gif';
  const q = String(req.query.q ?? '').trim().slice(0, 80);

  const klipyKey = process.env.KLIPY_API_KEY?.trim();
  const giphyKey = process.env.GIPHY_API_KEY?.trim();
  const tenorKey = process.env.TENOR_API_KEY?.trim();

  try {
    if (klipyKey) {
      const items = await fetchFromKlipy(klipyKey, kind, q, auth.user.id);
      return res.status(200).json({ configured: true, provider: 'klipy', items });
    }
    if (giphyKey) {
      const items = await fetchFromGiphy(giphyKey, kind, q);
      return res.status(200).json({ configured: true, provider: 'giphy', items });
    }
    if (tenorKey) {
      const items = await fetchFromTenor(tenorKey, kind, q);
      return res.status(200).json({ configured: true, provider: 'tenor', items });
    }

    // Zero-API-key mode: return live Google Noto Animated Emoji Stickers/Reactions
    const notoItems = getZeroKeyNotoItems(kind, q);
    return res.status(200).json({
      configured: false,
      provider: 'noto-animated',
      items: notoItems,
    });
  } catch {
    return res.status(200).json({
      configured: false,
      provider: 'noto-animated',
      items: getZeroKeyNotoItems(kind, q),
    });
  }
}
