export type HapticStyle = 'light' | 'medium' | 'selection' | 'success';

interface OutPostAndroidBridge {
  haptic?: (style: string) => void;
  setSystemBarTheme?: (isDark: boolean) => void;
  onAppReady?: () => void;
}

declare global {
  interface Window {
    OutPostAndroid?: OutPostAndroidBridge;
  }
}

export function triggerHaptic(style: HapticStyle = 'light'): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.OutPostAndroid?.haptic) {
      window.OutPostAndroid.haptic(style);
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      const ms = style === 'medium' ? 18 : style === 'success' ? 14 : 8;
      navigator.vibrate(ms);
    }
  } catch {
    // Ignore haptic failures on restricted devices
  }
}

export function syncAndroidSystemBars(isDark: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.OutPostAndroid?.setSystemBarTheme?.(isDark);
  } catch {
    // Ignore on web/desktop
  }
}

export function notifyAndroidAppReady(): void {
  if (typeof window === 'undefined') return;
  try {
    window.OutPostAndroid?.onAppReady?.();
  } catch {
    // Ignore
  }
}
