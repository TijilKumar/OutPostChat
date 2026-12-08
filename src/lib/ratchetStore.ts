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
  synced?: boolean;
  syncedVersion?: number;
}

const DB_NAME = 'outpostchat_ratchet_v3';
const STORE_NAME = 'vault';
const memoryCache = new Map<string, unknown>();
let cachedDbPromise: Promise<IDBDatabase | null> | null = null;

const IDB_TIMEOUT_MS = 1500;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (!db) cachedDbPromise = null;
      resolve(db);
    };
    const timer = window.setTimeout(() => finish(null), IDB_TIMEOUT_MS);

    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          cachedDbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          cachedDbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });

  return cachedDbPromise;
}

async function idbGet<T>(key: string): Promise<T | null> {
  if (memoryCache.has(key)) {
    return (memoryCache.get(key) as T | undefined) ?? null;
  }
  const db = await openDb();
  if (!db) {
    return null;
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(val);
    };
    const timer = window.setTimeout(() => finish(null), IDB_TIMEOUT_MS);

    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const val = (req.result as T | undefined) ?? null;
        if (val !== null) {
          memoryCache.set(key, val);
        }
        finish(val);
      };
      req.onerror = () => finish(null);
      tx.onabort = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  memoryCache.set(key, value);
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, IDB_TIMEOUT_MS);

    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(value, key);
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

async function idbDeletePrefix(prefix: string): Promise<void> {
  for (const k of Array.from(memoryCache.keys())) {
    if (k.startsWith(prefix)) memoryCache.delete(k);
  }
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, IDB_TIMEOUT_MS);

    try {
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
          finish();
        }
      };
      req.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export async function getLocalPrekeys(userId: string): Promise<LocalPrekeyStore | null> {
  return idbGet<LocalPrekeyStore>(`prekeys:${userId}`);
}

export async function saveLocalPrekeys(userId: string, store: LocalPrekeyStore): Promise<void> {
  await idbSet(`prekeys:${userId}`, store);
}

export async function peekLocalOneTimePrekey(
  userId: string,
  keyId: string
): Promise<string | null> {
  const store = await getLocalPrekeys(userId);
  return store?.oneTimePrekeys[keyId]?.privateKey ?? null;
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

export async function deleteRatchetSession(userId: string, convId: string): Promise<void> {
  await idbDeletePrefix(`session:${userId}:${convId}`);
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
