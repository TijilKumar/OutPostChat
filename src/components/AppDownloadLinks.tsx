import React, { useMemo } from 'react';
import { Download, Monitor, Smartphone } from 'lucide-react';
import {
  ANDROID_DOWNLOAD_URL,
  DESKTOP_DOWNLOAD_URL,
  isNativeAppWrapper,
} from '../lib/platform';

interface AppDownloadLinksProps {
  variant: 'auth' | 'drawer' | 'empty-chat';
}

export const AppDownloadLinks: React.FC<AppDownloadLinksProps> = ({ variant }) => {
  const hiddenInWrapper = useMemo(() => isNativeAppWrapper(), []);
  if (hiddenInWrapper) return null;

  if (variant === 'empty-chat') {
    return (
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
        <a
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.zip"
          className="group inline-flex items-center gap-2 px-4 py-2 rounded-full bg-black/42 hover:bg-black/60 dark:bg-[#17212B]/90 dark:hover:bg-[#1E2C3A] text-white text-xs font-semibold shadow-md border border-white/15 transition active:scale-[0.98]"
        >
          <Monitor className="w-3.5 h-3.5 text-sky-400" />
          <span>Desktop App (.zip)</span>
          <Download className="w-3 h-3 opacity-70 group-hover:translate-y-0.5 transition-transform" />
        </a>
        <a
          href={ANDROID_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.apk"
          className="group inline-flex items-center gap-2 px-4 py-2 rounded-full bg-black/42 hover:bg-black/60 dark:bg-[#17212B]/90 dark:hover:bg-[#1E2C3A] text-white text-xs font-semibold shadow-md border border-white/15 transition active:scale-[0.98]"
        >
          <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
          <span>Android App (.apk)</span>
          <Download className="w-3 h-3 opacity-70 group-hover:translate-y-0.5 transition-transform" />
        </a>
      </div>
    );
  }

  if (variant === 'drawer') {
    return (
      <div className="pt-2 mt-2 border-t border-[var(--tg-border)] px-1 space-y-1">
        <div className="px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--tg-muted)]">
          Get OutPostChat Apps
        </div>
        <a
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.zip"
          className="w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl text-[13.5px] font-medium hover:bg-[var(--tg-surface)] transition"
        >
          <span className="flex items-center gap-3 min-w-0">
            <span className="w-7 h-7 rounded-lg bg-sky-500 text-white flex items-center justify-center shrink-0">
              <Monitor className="w-4 h-4" />
            </span>
            <span className="truncate">Desktop App (.zip)</span>
          </span>
          <Download className="w-3.5 h-3.5 text-[var(--tg-muted)] shrink-0" />
        </a>
        <a
          href={ANDROID_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.apk"
          className="w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl text-[13.5px] font-medium hover:bg-[var(--tg-surface)] transition"
        >
          <span className="flex items-center gap-3 min-w-0">
            <span className="w-7 h-7 rounded-lg bg-emerald-500 text-white flex items-center justify-center shrink-0">
              <Smartphone className="w-4 h-4" />
            </span>
            <span className="truncate">Android App (.apk)</span>
          </span>
          <Download className="w-3.5 h-3.5 text-[var(--tg-muted)] shrink-0" />
        </a>
      </div>
    );
  }

  return (
    <div className="mt-3.5 rounded-[20px] bg-[var(--tg-sidebar)]/95 border border-[var(--tg-border)] shadow-[0_12px_36px_rgba(0,0,0,0.16)] p-3.5">
      <div className="flex items-center justify-between mb-2.5 px-1">
        <span className="text-[11.5px] font-semibold text-[var(--tg-text)]">
          Download Official Apps
        </span>
        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-[var(--tg-accent)]/12 text-[var(--tg-accent)]">
          Direct Release
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2.5">
        <a
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.zip"
          className="group flex items-center gap-2.5 p-2.5 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] border border-[var(--tg-border)] hover:border-sky-500/45 transition active:scale-[0.98]"
        >
          <span className="w-9 h-9 rounded-xl bg-sky-500/15 text-sky-500 dark:text-sky-400 flex items-center justify-center shrink-0">
            <Monitor className="w-4 h-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold leading-tight truncate flex items-center gap-1">
              <span>Desktop</span>
              <Download className="w-3 h-3 text-[var(--tg-muted)] group-hover:text-sky-500 transition-colors" />
            </div>
            <div className="text-[10.5px] text-[var(--tg-muted)] truncate mt-0.5">
              v1.0.0 • .zip
            </div>
          </div>
        </a>

        <a
          href={ANDROID_DOWNLOAD_URL}
          target="_blank"
          rel="noopener noreferrer"
          download="OutPostChat.apk"
          className="group flex items-center gap-2.5 p-2.5 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] border border-[var(--tg-border)] hover:border-emerald-500/45 transition active:scale-[0.98]"
        >
          <span className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 flex items-center justify-center shrink-0">
            <Smartphone className="w-4 h-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold leading-tight truncate flex items-center gap-1">
              <span>Android</span>
              <Download className="w-3 h-3 text-[var(--tg-muted)] group-hover:text-emerald-500 transition-colors" />
            </div>
            <div className="text-[10.5px] text-[var(--tg-muted)] truncate mt-0.5">
              v1.0.1 • .apk
            </div>
          </div>
        </a>
      </div>
    </div>
  );
};
