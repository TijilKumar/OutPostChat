import React, { useEffect } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert, X } from 'lucide-react';
import { useAppStore } from '../store/useAppStore';

export const PrivacyOverlay: React.FC = () => {
  const isScreenBlurred = useAppStore((s) => s.isScreenBlurred);
  const privacyReason = useAppStore((s) => s.privacyReason);
  const setScreenBlurred = useAppStore((s) => s.setScreenBlurred);
  const toasts = useAppStore((s) => s.toasts);
  const dismissToast = useAppStore((s) => s.dismissToast);

  useEffect(() => {
    if (toasts.length === 0) return;
    const timers = toasts.map((t) => window.setTimeout(() => dismissToast(t.id), 3800));
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [toasts, dismissToast]);

  return (
    <>
      <AnimatePresence>
        {isScreenBlurred && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="fixed inset-0 z-[90] backdrop-blur-2xl bg-[#070B11]/85 flex flex-col items-center justify-center p-6 text-center select-none"
          >
            <div className="w-20 h-20 rounded-2xl overflow-hidden shadow-2xl border border-white/10 mb-5">
              <img src="/logo.png" alt="OutPostChat" className="w-full h-full object-cover" />
            </div>
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-amber-300 text-xs font-medium mb-3">
              <ShieldAlert className="w-4 h-4" />
              Zero-Knowledge Privacy Shield Active
            </div>
            <h2 className="text-xl font-semibold text-white mb-1">Viewport Protected</h2>
            <p className="text-sm text-slate-400 max-w-sm mb-5">
              {privacyReason ?? 'Chat contents are concealed while the window is inactive.'}
            </p>
            <button
              type="button"
              onClick={() => setScreenBlurred(false, null)}
              className="px-5 py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-sm font-medium transition cursor-pointer"
            >
              Resume Secure Session
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Floating Toasts */}
      <div className="fixed top-3 inset-x-0 sm:inset-x-auto sm:top-4 sm:right-4 z-[95] flex flex-col items-center sm:items-end gap-2 sm:max-w-sm w-full pointer-events-none px-4 sm:px-0 pt-safe">
        <AnimatePresence>
          {toasts.map((t) => {
            const Icon =
              t.tone === 'warning'
                ? AlertTriangle
                : t.tone === 'danger'
                ? ShieldAlert
                : t.tone === 'success'
                ? CheckCircle2
                : Info;
            const toneClasses =
              t.tone === 'warning'
                ? 'border-amber-400/35 bg-amber-950/88 text-amber-100'
                : t.tone === 'danger'
                ? 'border-rose-400/35 bg-rose-950/88 text-rose-100'
                : t.tone === 'success'
                ? 'border-emerald-400/35 bg-emerald-950/88 text-emerald-100'
                : 'border-sky-400/25 bg-[#17212B]/90 text-slate-100';

            return (
              <motion.div
                key={t.id}
                initial={{ opacity: 0, y: -14, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -10, scale: 0.94 }}
                transition={{ type: 'spring', stiffness: 440, damping: 30 }}
                className={`pointer-events-auto flex items-center gap-2.5 px-4 py-2.5 rounded-2xl border shadow-[0_12px_32px_rgba(0,0,0,0.42)] backdrop-blur-xl text-xs font-medium max-w-[340px] w-full sm:w-auto ${toneClasses}`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="flex-1 leading-snug">{t.title}</span>
                <button
                  type="button"
                  onClick={() => dismissToast(t.id)}
                  className="opacity-70 hover:opacity-100 cursor-pointer p-0.5 rounded-full hover:bg-white/10 transition"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </>
  );
};
