export const DESKTOP_DOWNLOAD_URL =
  'https://github.com/TijilKumar/OutPostChat/releases/download/v1.0.0/OutPostChat.zip';

export const ANDROID_DOWNLOAD_URL =
  'https://github.com/TijilKumar/OutPostChat/releases/download/v1.0.1/OutPostChat.apk';

/**
 * Detects whether the web app is running inside a packaged native/webview wrapper
 * (Android APK WebView, Electron desktop EXE, Tauri, Capacitor, or installed PWA).
 * Returns false in regular desktop/mobile web browsers.
 */
export function isNativeAppWrapper(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as Record<string, unknown>;
  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & {
        userAgentData?: { brands?: Array<{ brand?: string }> };
      })
    : null;
  const ua = nav?.userAgent ?? '';
  const isMobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);

  // 1. OutPostChat Android APK (`window.OutPostAndroid`) or Android System WebView (`; wv)`)
  if (
    win.OutPostAndroid !== undefined ||
    /;\s*wv\)/i.test(ua) ||
    /\bVersion\/4\.0\s+Chrome\//i.test(ua)
  ) {
    return true;
  }

  // 2. Electron / Edge WebView2 ("web to exe") desktop wrappers (including UA-spoofed builds)
  const proc = win.process as { type?: string; versions?: { electron?: string } } | undefined;
  const hasElectronBrand = Boolean(
    nav?.userAgentData?.brands?.some((b) => /electron/i.test(b.brand ?? ''))
  );
  const chromeObj = win.chrome as { webview?: unknown } | undefined;
  const isEmbeddedChromiumWithoutBrowserApi =
    !isMobileUa && /\bChrome\//i.test(ua) && win.chrome === undefined;

  if (
    /\bElectron\//i.test(ua) ||
    hasElectronBrand ||
    Boolean(proc?.versions?.electron) ||
    proc?.type === 'renderer' ||
    win.electronAPI !== undefined ||
    win.electron !== undefined ||
    win.ipcRenderer !== undefined ||
    win.nativefier !== undefined ||
    typeof win.require === 'function' ||
    chromeObj?.webview !== undefined ||
    isEmbeddedChromiumWithoutBrowserApi
  ) {
    return true;
  }

  // 3. Chromeless desktop window (no browser tab/URL bar: Electron / WebView2 / --app)
  const outerH = typeof window.outerHeight === 'number' ? window.outerHeight : 0;
  const innerH = typeof window.innerHeight === 'number' ? window.innerHeight : 0;
  const screenH = typeof window.screen?.height === 'number' ? window.screen.height : 0;
  const isFullscreen =
    (typeof document !== 'undefined' && Boolean(document.fullscreenElement)) ||
    (screenH > 0 && innerH >= screenH - 10);
  if (
    !isMobileUa &&
    outerH > 0 &&
    innerH > 0 &&
    !isFullscreen &&
    outerH >= innerH &&
    outerH - innerH <= 56
  ) {
    return true;
  }

  // 4. Other native wrappers or installed standalone PWA
  if (
    win.__TAURI__ !== undefined ||
    win.__TAURI_INTERNALS__ !== undefined ||
    win.Capacitor !== undefined ||
    win.cordova !== undefined ||
    Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches)
  ) {
    return true;
  }

  return false;
}
