import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

const DEVICE_STORAGE_KEY = 'outpost_device_id_v1';
const IDB_NAME = 'outpost-device-db';
const IDB_STORE = 'meta';
const IDB_KEY = 'device_id';

let cachedDeviceId: string | null = null;
let cachedDeviceFp: string | null = null;
let inflightIdentityPromise: Promise<{ deviceId: string; deviceFingerprint: string }> | null = null;

function generateToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const buf = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i++) {
      buf[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytesToHex(buf);
}

function readIdbDeviceId(): Promise<string | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          const tx = db.transaction(IDB_STORE, 'readonly');
          const getReq = tx.objectStore(IDB_STORE).get(IDB_KEY);
          getReq.onsuccess = () => {
            const val = typeof getReq.result === 'string' ? getReq.result : null;
            db.close();
            resolve(val);
          };
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function writeIdbDeviceId(value: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(value, IDB_KEY);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          resolve();
        }
      };
      req.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function getOrCreateDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId;

  let fromLs: string | null = null;
  try {
    fromLs = window.localStorage.getItem(DEVICE_STORAGE_KEY);
  } catch {
    fromLs = null;
  }

  const fromIdb = await readIdbDeviceId();
  const chosen =
    (fromLs && /^[a-z0-9-]{16,64}$/i.test(fromLs) ? fromLs : null) ??
    (fromIdb && /^[a-z0-9-]{16,64}$/i.test(fromIdb) ? fromIdb : null) ??
    generateToken();

  try {
    if (fromLs !== chosen) {
      window.localStorage.setItem(DEVICE_STORAGE_KEY, chosen);
    }
  } catch {
    // Ignore storage errors in private browsing
  }
  if (fromIdb !== chosen) {
    void writeIdbDeviceId(chosen);
  }

  cachedDeviceId = chosen;
  return chosen;
}

function getWebGlSignal(): string {
  try {
    const canvas = document.createElement('canvas');
    const gl =
      canvas.getContext('webgl') ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (!gl) return 'no-webgl';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return String(gl.getParameter(gl.RENDERER) ?? '');
    const vendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? '');
    const renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '');
    return `${vendor}|${renderer}`;
  } catch {
    return 'webgl-err';
  }
}

function getCanvasSignal(): string {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 220;
    canvas.height = 40;
    const ctx = canvas.getContext('2d');
    if (!ctx) return 'no-2d';
    ctx.textBaseline = 'top';
    ctx.font = '14px Arial';
    ctx.fillStyle = '#3390EC';
    ctx.fillRect(10, 4, 90, 20);
    ctx.fillStyle = '#0F172A';
    ctx.fillText('OutPostChat-FP', 14, 8);
    return canvas.toDataURL().slice(-64);
  } catch {
    return '2d-err';
  }
}

function computeDeviceFingerprint(): string {
  if (cachedDeviceFp) return cachedDeviceFp;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return '0'.repeat(64);
  }

  const nav = navigator as Navigator & { deviceMemory?: number };
  const tz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
    } catch {
      return '';
    }
  })();

  const rawSignals = [
    nav.userAgent ?? '',
    nav.platform ?? '',
    nav.language ?? '',
    Array.isArray(nav.languages) ? nav.languages.join(',') : '',
    tz,
    `${window.screen?.width ?? 0}x${window.screen?.height ?? 0}x${window.screen?.colorDepth ?? 0}`,
    String(window.devicePixelRatio ?? 1),
    String(nav.hardwareConcurrency ?? 0),
    String(nav.deviceMemory ?? 0),
    String(nav.maxTouchPoints ?? 0),
    getWebGlSignal(),
    getCanvasSignal(),
  ].join('||');

  const digest = sha256(new TextEncoder().encode(rawSignals));
  cachedDeviceFp = bytesToHex(digest);
  return cachedDeviceFp;
}

export async function getClientDeviceHeaders(): Promise<{
  deviceId: string;
  deviceFingerprint: string;
}> {
  if (typeof window === 'undefined') {
    return { deviceId: '', deviceFingerprint: '' };
  }
  if (cachedDeviceId && cachedDeviceFp) {
    return { deviceId: cachedDeviceId, deviceFingerprint: cachedDeviceFp };
  }
  if (!inflightIdentityPromise) {
    inflightIdentityPromise = (async () => {
      const [deviceId, deviceFingerprint] = await Promise.all([
        getOrCreateDeviceId(),
        Promise.resolve(computeDeviceFingerprint()),
      ]);
      return { deviceId, deviceFingerprint };
    })();
  }
  return inflightIdentityPromise;
}
