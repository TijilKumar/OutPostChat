import { useEffect, useRef } from 'react';
import { useAppStore } from '../store/useAppStore';

export function useScreenPrivacy() {
  const user = useAppStore((s) => s.user);
  const privacy = useAppStore((s) => s.privacy);
  const setScreenBlurred = useAppStore((s) => s.setScreenBlurred);
  const pushToast = useAppStore((s) => s.pushToast);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!user) {
      setScreenBlurred(false, null);
      return;
    }

    const triggerTemporaryShield = (reason: string, durationMs = 2600) => {
      setScreenBlurred(true, reason);
      pushToast(reason, 'warning');
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (document.hasFocus() && document.visibilityState === 'visible') {
          setScreenBlurred(false, null);
        }
      }, durationMs);
    };

    const handleBlur = () => {
      if (privacy.blurOnWindowLeave) {
        setScreenBlurred(true, 'Window lost focus — Privacy shield engaged');
      }
    };

    const handleFocus = () => {
      if (privacy.blurOnWindowLeave) {
        setScreenBlurred(false, null);
      }
    };

    const handleVisibility = () => {
      if (privacy.blurOnWindowLeave && document.visibilityState !== 'visible') {
        setScreenBlurred(true, 'Tab hidden — Privacy shield engaged');
      } else if (document.visibilityState === 'visible' && document.hasFocus()) {
        setScreenBlurred(false, null);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!privacy.blockScreenshots) return;

      const key = e.key.toLowerCase();
      const isPrintScreen = key === 'printscreen';
      const isSaveOrPrint = (e.ctrlKey || e.metaKey) && (key === 'p' || key === 's');
      const isSnipping = (e.ctrlKey || e.metaKey) && e.shiftKey && (key === 's' || key === '3' || key === '4' || key === '5');

      if (isPrintScreen || isSaveOrPrint || isSnipping) {
        e.preventDefault();
        e.stopPropagation();
        triggerTemporaryShield('Screen capture / export shortcut blocked');
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (privacy.blockScreenshots && e.key.toLowerCase() === 'printscreen') {
        triggerTemporaryShield('PrintScreen detected — Viewport shielded');
        try {
          void navigator.clipboard?.writeText('');
        } catch {
          // Clipboard permission may be denied
        }
      }
    };

    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });

    return () => {
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [user, privacy.blurOnWindowLeave, privacy.blockScreenshots, setScreenBlurred, pushToast]);
}

/**
 * Privacy-safe Web Notification: reveals only sender displayName and generic copy.
 * Never exposes message plaintext to OS notification daemons or push relays.
 */
export function showPrivacySafeNotification(senderDisplayName: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;

  try {
    const n = new Notification(senderDisplayName, {
      body: 'New encrypted message',
      icon: '/logo.png',
      tag: 'outpostchat-msg',
      silent: false,
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    // Ignore if blocked by browser
  }
}

export function showIncomingCallNotification(callerDisplayName: string, callId: string) {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;

  try {
    const n = new Notification(`Incoming Call • ${callerDisplayName}`, {
      body: 'Tap to answer end-to-end encrypted voice call',
      icon: '/logo.png',
      tag: `outpost-call-${callId}`,
      requireInteraction: true,
    });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    // Ignore
  }
}
