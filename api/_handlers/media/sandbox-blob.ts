import type { VercelRequest, VercelResponse } from '@vercel/node';
import { authenticateRequest, verifyCsrfAndOrigin } from '../../_lib/security.js';
import { getSandboxDb, isSupabaseConfigured } from '../../_lib/supabase.js';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (isSupabaseConfigured()) {
    return res.status(404).json({ error: 'Not found' });
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const storagePath = String(req.query.path ?? '');
  if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.enc$/i.test(storagePath)) {
    return res.status(400).json({ error: 'Invalid storagePath' });
  }
  const [conversationId, uploaderId] = storagePath.split('/');
  const db = getSandboxDb();
  const conv = db.conversations.find((c) => c.id === conversationId);
  const isDmParticipant =
    conv && (conv.participant_a === auth.user.id || conv.participant_b === auth.user.id);
  const isGrpMember = db.group_members.some(
    (gm) => gm.group_id === conversationId && gm.user_id === auth.user.id
  );
  if (!isDmParticipant && !isGrpMember) {
    return res.status(404).json({ error: 'Not found' });
  }

  if (req.method === 'PUT') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    if (uploaderId !== auth.user.id) {
      return res.status(403).json({ error: 'Cannot overwrite another user media path' });
    }
    const raw = req.body;
    let buf: Uint8Array;
    if (typeof raw === 'string') {
      buf = Buffer.from(raw, 'base64');
    } else if (Buffer.isBuffer(raw)) {
      buf = new Uint8Array(raw);
    } else if (raw && typeof raw === 'object' && 'data' in (raw as Record<string, unknown>)) {
      buf = Buffer.from(String((raw as Record<string, unknown>).data), 'base64');
    } else {
      buf = new Uint8Array(0);
    }
    if (buf.byteLength === 0 || buf.byteLength > 26_214_400) {
      return res.status(413).json({ error: 'Payload exceeds 25 MiB limit or is empty' });
    }
    const reservation = db.reserved_uploads.get(storagePath);
    if (reservation && buf.byteLength > reservation.size_bytes) {
      return res.status(413).json({ error: 'Uploaded media exceeds reserved size quota' });
    }
    db.blobs.set(storagePath, buf);
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'GET') {
    const blob = db.blobs.get(storagePath);
    if (!blob) return res.status(404).json({ error: 'Blob not found' });
    res.setHeader('Content-Type', 'application/octet-stream');
    return res.status(200).send(Buffer.from(blob));
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
