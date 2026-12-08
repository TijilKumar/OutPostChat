import { afterEach, describe, expect, it, vi } from 'vitest';
import { isNativeAppWrapper } from './platform';

describe('isNativeAppWrapper', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns false in standard desktop and mobile web browsers', () => {
    vi.stubGlobal('window', {
      chrome: {},
      outerHeight: 980,
      innerHeight: 870,
      screen: { height: 1080 },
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

  it('returns true inside Electron web-to-exe desktop app (including UA-spoofed windows)', () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 OutPostChat/1.0.0 Chrome/128.0.0.0 Electron/32.0.0 Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(true);

    // UA-spoofed Electron window with contextIsolation=true (missing window.chrome and compact titlebar)
    vi.stubGlobal('window', {
      outerHeight: 760,
      innerHeight: 722,
      screen: { height: 1080 },
      matchMedia: () => ({ matches: false }),
    });
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    });
    expect(isNativeAppWrapper()).toBe(true);
  });
});
