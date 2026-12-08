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
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  const ua = nav?.userAgent ?? '';

  // OutPostChat Android APK (`window.OutPostAndroid`) or Android System WebView (`; wv)`)
  if (
    win.OutPostAndroid !== undefined ||
    /;\s*wv\)/i.test(ua) ||
    /\bVersion\/4\.0\s+Chrome\//i.test(ua)
  ) {
    return true;
  }

  // Electron ("web to exe") desktop wrapper
  const proc = win.process as { type?: string; versions?: { electron?: string } } | undefined;
  if (
    /\bElectron\//i.test(ua) ||
    Boolean(proc?.versions?.electron) ||
    proc?.type === 'renderer' ||
    win.electronAPI !== undefined ||
    win.electron !== undefined
  ) {
    return true;
  }

  // Other native wrappers or installed standalone PWA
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
