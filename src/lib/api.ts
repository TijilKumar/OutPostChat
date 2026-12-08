import { getClientDeviceHeaders } from './device';

function getCsrfToken(): string {
  const cookies = document.cookie.split(';');
  for (const part of cookies) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === 'outpost_csrf') {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiFetch<T = unknown>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body && !(options.body instanceof Uint8Array)) {
    headers.set('Content-Type', 'application/json');
  }
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrf = getCsrfToken();
    if (csrf) {
      headers.set('X-OutPost-CSRF', csrf);
    }
  }

  try {
    const { deviceId, deviceFingerprint } = await getClientDeviceHeaders();
    if (deviceId && !headers.has('X-OutPost-Device-Id')) {
      headers.set('X-OutPost-Device-Id', deviceId);
    }
    if (deviceFingerprint && !headers.has('X-OutPost-Device-FP')) {
      headers.set('X-OutPost-Device-FP', deviceFingerprint);
    }
  } catch {
    // Ignore device header failures in restricted environments
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 15_000);
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      method,
      headers,
      credentials: 'same-origin',
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new ApiError(408, 'Request timed out');
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { error: text };
    }
  }

  if (!res.ok) {
    throw new ApiError(res.status, String(data.error ?? `Request failed (${res.status})`));
  }

  return data as T;
}
