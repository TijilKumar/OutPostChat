import { afterEach, describe, expect, it, vi } from 'vitest';
import { isNativeAppWrapper } from './platform';

describe('isNativeAppWrapper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns false in standard desktop and mobile web browsers', () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(false);

    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(false);
  });

  it('returns true inside Android APK WebView', () => {
    vi.stubGlobal('window', {
      OutPostAndroid: {},
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(true);

    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(true);
  });

  it('returns true inside Electron web-to-exe desktop app', () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 OutPostChat/1.0.0 Chrome/128.0.0.0 Electron/32.0.0 Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(true);

    vi.stubGlobal('window', {
      process: { type: 'renderer', versions: { electron: '32.0.0' } },
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0' });
    expect(isNativeAppWrapper()).toBe(true);
  });
});
