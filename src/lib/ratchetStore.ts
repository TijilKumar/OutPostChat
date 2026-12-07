import type { DecryptedMessagePayload } from '../types';
import type { RatchetSessionState } from './ratchet';

export interface LocalPrekeyStore {
  signedPrekey: {
    keyId: number;
    publicKey: string;
    privateKey: string;
    signature: string;
  };
  oneTimePrekeys: Record<string, { keyId: string; publicKey: string; privateKey: string }>;
}

const DB_NAME = 'outpostchat_ratchet_v3';
const STORE_NAME = 'vault';
const memoryFallback = new Map<string, unknown>();

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openDb();
  if (!db) {
    return (memoryFallback.get(key) as T | undefined) ?? null;
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
    req.onerror = () => resolve(null);
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  if (!db) {
    memoryFallback.set(key, value);
    return;
  }
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

async function idbDeletePrefix(prefix: string): Promise<void> {
  for (const k of Array.from(memoryFallback.keys())) {
    if (k.startsWith(prefix)) memoryFallback.delete(k);
  }
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        if (String(cursor.key).startsWith(prefix)) {
          cursor.delete();
        }
        cursor.continue();
      } else {
        resolve();
      }
    };
    req.onerror = () => resolve();
  });
}

export async function getLocalPrekeys(userId: string): Promise<LocalPrekeyStore | null> {
  return idbGet<LocalPrekeyStore>(`prekeys:${userId}`);
}

export async function saveLocalPrekeys(userId: string, store: LocalPrekeyStore): Promise<void> {
  await idbSet(`prekeys:${userId}`, store);
}

export async function consumeLocalOneTimePrekey(
  userId: string,
  keyId: string
): Promise<string | null> {
  const store = await getLocalPrekeys(userId);
  if (!store) return null;
  const entry = store.oneTimePrekeys[keyId];
  if (!entry) return null;
  const priv = entry.privateKey;
  delete store.oneTimePrekeys[keyId];
  await saveLocalPrekeys(userId, store);
  return priv;
}

export async function getRatchetSession(
  userId: string,
  convId: string
): Promise<RatchetSessionState | null> {
  return idbGet<RatchetSessionState>(`session:${userId}:${convId}`);
}

export async function saveRatchetSession(
  userId: string,
  convId: string,
  state: RatchetSessionState
): Promise<void> {
  await idbSet(`session:${userId}:${convId}`, state);
}

export async function getCachedDecryptedMessage(
  userId: string,
  convId: string,
  msgKeyId: string
): Promise<DecryptedMessagePayload | null> {
  return idbGet<DecryptedMessagePayload>(`msg:${userId}:${convId}:${msgKeyId}`);
}

export async function cacheDecryptedMessage(
  userId: string,
  convId: string,
  msgKeyId: string,
  payload: DecryptedMessagePayload
): Promise<void> {
  await idbSet(`msg:${userId}:${convId}:${msgKeyId}`, payload);
}

export async function clearRatchetVault(userId: string): Promise<void> {
  await idbDeletePrefix(`prekeys:${userId}`);
  await idbDeletePrefix(`session:${userId}:`);
  await idbDeletePrefix(`msg:${userId}:`);
}
