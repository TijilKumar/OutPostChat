import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'framer-motion';
import {
  BarChart2,
  BellOff,
  CalendarClock,
  Check,
  CheckCheck,
  CheckSquare,
  Clock,
  Copy,
  CornerUpLeft,
  Download,
  Edit3,
  Eye,
  FileText,
  Flame,
  Forward,
  KeyRound,
  Lock,
  Pause,
  Pin,
  Play,
  ShieldAlert,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { apiFetch, fetchEncryptedMediaBytes } from '../lib/api';
import { decryptMediaBytes } from '../lib/crypto';
import { triggerHaptic } from '../lib/haptics';
import { downloadOpkeyFile } from '../lib/recovery';
import { formatPreviewText } from '../lib/preview';
import { REACTION_EMOJIS } from '../lib/stickers';
import { useAppStore } from '../store/useAppStore';
import type { ChatMessage } from '../types';

interface MessageBubbleProps {
  message: ChatMessage;
  isOwn: boolean;
  isGroupStart: boolean;
  isGroupEnd: boolean;
  isHighlighted?: boolean;
  peerDisplayName: string;
  senderName?: string;
  selectionMode?: boolean;
  isSelected?: boolean;
  onToggleSelect?: (msg: ChatMessage) => void;
  onStartSelect?: (msg: ChatMessage) => void;
  onVotePoll?: (msg: ChatMessage, optionIndices: number[]) => void;
  onDispatchScheduled?: (msg: ChatMessage) => void;
  onReply: (msg: ChatMessage) => void;
  onForward: (msg: ChatMessage) => void;
  onPin: (msg: ChatMessage) => void;
  onEdit: (msg: ChatMessage) => void;
  onDelete: (msg: ChatMessage, mode: 'me' | 'everyone') => void;
  onReact: (msg: ChatMessage, emoji: string) => void;
  onJumpToMessage: (messageId: string) => void;
  onOpenLightbox: (url: string, title: string) => void;
  onMentionClick?: (username: string) => void;
}

const WAVEFORM_BARS = [
  32, 58, 86, 44, 78, 52, 95, 40, 72, 48, 88, 62, 38, 74, 54, 90, 42, 68, 50, 82, 46, 64,
];

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatAudioSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function renderTextWithMentions(
  chunk: string,
  keyPrefix: string,
  mentionClassName: string,
  onMentionClick?: (username: string) => void
): React.ReactNode {
  if (!onMentionClick) return chunk;
  const mentionRegex = /@([a-zA-Z0-9_]{3,24})/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = mentionRegex.exec(chunk)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? chunk[idx - 1] : '';
    const nextChar = idx + match[0].length < chunk.length ? chunk[idx + match[0].length] : '';
    const invalidBoundary =
      (prevChar && /[a-zA-Z0-9_.]/.test(prevChar)) ||
      (nextChar && /[a-zA-Z0-9_]/.test(nextChar));

    if (invalidBoundary) {
      continue;
    }

    if (idx > lastIndex) {
      nodes.push(
        <React.Fragment key={`${keyPrefix}-t-${lastIndex}`}>
          {chunk.slice(lastIndex, idx)}
        </React.Fragment>
      );
    }

    const handle = match[1].toLowerCase();
    nodes.push(
      <button
        key={`${keyPrefix}-m-${idx}`}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onMentionClick(handle);
        }}
        title={`Open @${handle}`}
        className={mentionClassName}
      >
        {match[0]}
      </button>
    );
    lastIndex = idx + match[0].length;
  }

  if (lastIndex === 0) return chunk;
  if (lastIndex < chunk.length) {
    nodes.push(
      <React.Fragment key={`${keyPrefix}-tail`}>
        {chunk.slice(lastIndex)}
      </React.Fragment>
    );
  }
  return nodes;
}

const SpoilerSpan: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [revealed, setRevealed] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const toggleReveal = (e: React.MouseEvent) => {
    e.stopPropagation();
    triggerHaptic('light');
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!revealed) {
      setRevealed(true);
      timerRef.current = window.setTimeout(() => {
        setRevealed(false);
        timerRef.current = null;
      }, 10_000);
    } else {
      setRevealed(false);
    }
  };

  return (
    <span
      role="button"
      tabIndex={0}
      onClick={toggleReveal}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleReveal(e as unknown as React.MouseEvent);
        }
      }}
      title={revealed ? 'Revealed (auto-hides in 10s — tap to hide)' : 'Tap to reveal spoiler'}
      className={
        revealed
          ? 'inline rounded px-1 py-0.5 bg-white/12 dark:bg-black/25 cursor-pointer transition-colors'
          : 'tg-spoiler-hidden'
      }
    >
      {children}
    </span>
  );
};

function renderInlineFormatting(
  chunk: string,
  keyPrefix: string,
  mentionClass: string,
  onMentionClick?: (username: string) => void
): React.ReactNode {
  const tokenRegex = /(```[\s\S]+?```|\|\|[\s\S]+?\|\||\*\*.+?\*\*|\*[^*\n]+?\*|`[^`\n]+?`)/g;
  const parts = chunk.split(tokenRegex);
  return parts.map((segment, idx) => {
    const k = `${keyPrefix}-fmt-${idx}`;
    if (!segment) return null;
    if (segment.startsWith('```') && segment.endsWith('```') && segment.length > 6) {
      const codeBody = segment.slice(3, -3).replace(/^\n/, '');
      return (
        <pre
          key={k}
          className="my-1.5 p-2.5 rounded-xl bg-black/25 dark:bg-black/45 border border-white/10 font-mono text-[12px] leading-relaxed overflow-x-auto select-text"
        >
          <code>{codeBody}</code>
        </pre>
      );
    }
    if (segment.startsWith('||') && segment.endsWith('||') && segment.length > 4) {
      return (
        <SpoilerSpan key={k}>
          {renderTextWithMentions(segment.slice(2, -2), k, mentionClass, onMentionClick)}
        </SpoilerSpan>
      );
    }
    if (segment.startsWith('**') && segment.endsWith('**') && segment.length > 4) {
      return (
        <strong key={k} className="font-bold">
          {renderTextWithMentions(segment.slice(2, -2), k, mentionClass, onMentionClick)}
        </strong>
      );
    }
    if (segment.startsWith('*') && segment.endsWith('*') && segment.length > 2) {
      return (
        <em key={k} className="italic">
          {renderTextWithMentions(segment.slice(1, -1), k, mentionClass, onMentionClick)}
        </em>
      );
    }
    if (segment.startsWith('`') && segment.endsWith('`') && segment.length > 2) {
      return (
        <code
          key={k}
          className="px-1.5 py-0.5 rounded bg-black/15 dark:bg-black/35 font-mono text-[12.5px] select-text"
        >
          {segment.slice(1, -1)}
        </code>
      );
    }
    return (
      <React.Fragment key={k}>
        {renderTextWithMentions(segment, k, mentionClass, onMentionClick)}
      </React.Fragment>
    );
  });
}

export function renderSafeText(
  text: string,
  options?: { isOwn?: boolean; onMentionClick?: (username: string) => void }
): React.ReactNode {
  const urlRegex = /(https?:\/\/[^\s<>"']+)/g;
  const parts = text.split(urlRegex);
  const mentionClass = options?.isOwn
    ? 'inline text-[#1D6D34] dark:text-[#7CC4FF] font-semibold hover:underline cursor-pointer'
    : 'inline text-[var(--tg-accent)] font-semibold hover:underline cursor-pointer';

  return parts.map((part, idx) => {
    if (part.startsWith('https://') || part.startsWith('http://')) {
      try {
        const parsed = new URL(part);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return (
            <a
              key={idx}
              href={parsed.toString()}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="underline text-[#1D6D34] dark:text-[#7CC4FF] decoration-current/50 hover:opacity-80 break-all"
            >
              {part}
            </a>
          );
        }
      } catch {
        // Fall through
      }
    }
    return (
      <React.Fragment key={idx}>
        {renderInlineFormatting(part, `p${idx}`, mentionClass, options?.onMentionClick)}
      </React.Fragment>
    );
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const GROUP_SENDER_COLORS = [
  '#4EA4F6',
  '#FF885E',
  '#4CC776',
  '#F2747B',
  '#B684F0',
  '#49C6CC',
];

function groupSenderColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return GROUP_SENDER_COLORS[Math.abs(hash) % GROUP_SENDER_COLORS.length];
}

function isSafeTenorProxyUrl(url?: string): boolean {
  return Boolean(url && url.startsWith('/api/media/tenor-asset?url='));
}

const MessageBubbleComponent: React.FC<MessageBubbleProps> = ({
  message,
  isOwn,
  isGroupStart,
  isGroupEnd,
  isHighlighted,
  senderName,
  selectionMode,
  isSelected,
  onToggleSelect,
  onStartSelect,
  onVotePoll,
  onDispatchScheduled,
  onReply,
  onForward,
  onPin,
  onEdit,
  onDelete,
  onReact,
  onJumpToMessage,
  onOpenLightbox,
  onMentionClick,
}) => {
  const currentUserId = useAppStore((s) => s.user?.id);
  const pushToast = useAppStore((s) => s.pushToast);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; alignRight: boolean }>({
    top: 120,
    left: 24,
    alignRight: false,
  });
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioProgress, setAudioProgress] = useState(0);
  const [audioCurrentSec, setAudioCurrentSec] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const menuPortalRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const openedByLongPressAtRef = useRef<number>(0);
  const swipeHapticFiredRef = useRef<boolean>(false);
  const [swipeX, setSwipeX] = useState(0);
  const [recoveryVisible, setRecoveryVisible] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const isBotMsg = message.senderId === 'outpostchat-bot';

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      const inBubble = bubbleRef.current?.contains(target);
      const inMenu = menuPortalRef.current?.contains(target);
      if (!inBubble && !inMenu) {
        setMenuOpen(false);
      }
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('touchstart', closeOnOutside, { passive: true });
    window.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('touchstart', closeOnOutside);
      window.removeEventListener('keydown', onEsc);
    };
  }, [menuOpen]);

  const payload = message.decrypted;
  const mediaMeta = payload?.media;
  const storagePath = mediaMeta?.storagePath;

  // Revoke any active object URL + stop audio ONLY on unmount
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = '';
        audioRef.current = null;
      }
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!mediaMeta || !storagePath) return;
    if (
      payload?.kind !== 'image' &&
      payload?.kind !== 'video' &&
      payload?.kind !== 'voice'
    ) {
      return;
    }
    if (objectUrlRef.current) return;

    let cancelled = false;

    const loadMedia = async () => {
      setMediaLoading(true);
      try {
        const { signedUrl } = await apiFetch<{ signedUrl: string }>(
          '/api/media/download-url',
          {
            method: 'POST',
            body: JSON.stringify({ storagePath }),
          }
        );
        const encryptedArr = await fetchEncryptedMediaBytes(signedUrl);
        const plainArr = await decryptMediaBytes(
          encryptedArr,
          mediaMeta.fileKeyBase64,
          mediaMeta.fileIvBase64
        );
        const fallbackMime =
          payload.kind === 'voice'
            ? 'audio/webm'
            : payload.kind === 'image'
            ? 'image/webp'
            : payload.kind === 'video'
            ? 'video/mp4'
            : 'application/octet-stream';
        const blob = new Blob([new Uint8Array(plainArr)], {
          type: mediaMeta.mimeType || fallbackMime,
        });
        const newUrl = URL.createObjectURL(blob);
        if (!cancelled) {
          objectUrlRef.current = newUrl;
          setMediaUrl(newUrl);
        } else {
          URL.revokeObjectURL(newUrl);
        }
      } catch {
        // Leave media unloaded on error
      } finally {
        if (!cancelled) setMediaLoading(false);
      }
    };

    void loadMedia();

    return () => {
      cancelled = true;
    };
  }, [storagePath, payload?.kind]);

  const handleDownloadFile = async () => {
    if (!mediaMeta) return;
    try {
      let url = mediaUrl;
      if (!url) {
        setMediaLoading(true);
        const { signedUrl } = await apiFetch<{ signedUrl: string }>(
          '/api/media/download-url',
          {
            method: 'POST',
            body: JSON.stringify({ storagePath: mediaMeta.storagePath }),
          }
        );
        const encryptedArr = await fetchEncryptedMediaBytes(signedUrl);
        const plainArr = await decryptMediaBytes(
          encryptedArr,
          mediaMeta.fileKeyBase64,
          mediaMeta.fileIvBase64
        );
        const blob = new Blob([new Uint8Array(plainArr)], {
          type: mediaMeta.mimeType || 'application/octet-stream',
        });
        url = URL.createObjectURL(blob);
        objectUrlRef.current = url;
        setMediaUrl(url);
      }
      const a = document.createElement('a');
      a.href = url;
      a.download = mediaMeta.fileName.replace(/[/\\?%*:|"<>]/g, '_');
      a.click();
    } finally {
      setMediaLoading(false);
    }
  };

  const toggleVoicePlay = async () => {
    if (!mediaUrl) return;
    if (!audioRef.current || audioRef.current.src !== mediaUrl) {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      const audio = new Audio(mediaUrl);
      audio.preload = 'auto';
      audio.volume = 1;
      audio.playbackRate = playbackRate;
      audio.ontimeupdate = () => {
        setAudioCurrentSec(audio.currentTime);
        if (audio.duration && Number.isFinite(audio.duration)) {
          setAudioProgress(audio.currentTime / audio.duration);
        }
      };
      audio.onended = () => {
        setAudioPlaying(false);
        setAudioProgress(0);
        setAudioCurrentSec(0);
      };
      audio.onerror = () => {
        setAudioPlaying(false);
        pushToast('Unable to play this voice message in browser', 'danger');
      };
      audioRef.current = audio;
    }
    if (audioPlaying) {
      audioRef.current.pause();
      setAudioPlaying(false);
    } else {
      audioRef.current.playbackRate = playbackRate;
      audioRef.current.volume = 1;
      try {
        await audioRef.current.play();
        setAudioPlaying(true);
      } catch {
        setAudioPlaying(false);
        pushToast('Audio playback failed — tap again or check device sound', 'danger');
      }
    }
  };

  const cycleVoiceSpeed = () => {
    const next: 1 | 1.5 | 2 = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    setPlaybackRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const openContextMenuSmart = (forceOpen = false) => {
    if (isBotMsg) return;
    if (bubbleRef.current && typeof window !== 'undefined') {
      const rect = bubbleRef.current.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const menuW = 300;
      const estMenuH = 420;

      // Keep floating reaction bar + menu cleanly inside viewport
      const clampedTop = Math.max(56, Math.min(rect.top - 48, vh - estMenuH - 20));
      const clampedLeft = isOwn
        ? Math.max(12, Math.min(rect.right - menuW, vw - menuW - 12))
        : Math.max(12, Math.min(rect.left, vw - menuW - 12));

      setMenuPos({ top: clampedTop, left: clampedLeft, alignRight: isOwn });
    }
    if (forceOpen && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(12);
      } catch {
        // Ignore vibrate failures
      }
    }
    setMenuOpen((v) => (forceOpen ? true : !v));
  };

  const handleCopyText = () => {
    if (!payload?.text) return;
    void navigator.clipboard.writeText(payload.text).then(() => {
      pushToast('Copied message text', 'success');
    });
  };

  const reactionCounts = Object.values(message.reactions ?? {}).reduce<Record<string, number>>(
    (acc, val) => {
      if (!val || val.startsWith('poll:')) return acc;
      acc[val] = (acc[val] ?? 0) + 1;
      return acc;
    },
    {}
  );
  const myRawReact = currentUserId ? message.reactions?.[currentUserId] : undefined;
  const myReaction = myRawReact && !myRawReact.startsWith('poll:') ? myRawReact : undefined;

  const myPollSelection = new Set<number>(
    myRawReact && myRawReact.startsWith('poll:')
      ? myRawReact
          .slice(5)
          .split(',')
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n >= 0)
      : []
  );

  const tenorStickerUrl =
    payload?.kind === 'sticker' && isSafeTenorProxyUrl(payload.stickerUrl)
      ? payload.stickerUrl
      : undefined;
  const tenorGifUrl =
    payload?.kind === 'gif' && isSafeTenorProxyUrl(payload.gifUrl)
      ? payload.gifUrl
      : undefined;

  const isBorderless = Boolean(tenorStickerUrl);
  const isPureText =
    payload?.kind === 'text' &&
    Boolean(payload.text) &&
    !payload.replyPreview &&
    !payload.forwardedFrom;

  const metaBadge = (
    <span
      className={`inline-flex items-center gap-1 text-[10.5px] leading-none select-none tabular-nums ${
        isBorderless
          ? 'px-2 py-0.5 rounded-full bg-black/45 text-white backdrop-blur-sm'
          : isOwn
          ? 'text-[var(--tg-bubble-out-meta)]'
          : 'text-[var(--tg-muted)]'
      }`}
    >
      {payload?.viewOnce && (
        <span title="View-Once" className="text-amber-500 dark:text-amber-400 inline-flex items-center">
          <Flame className="w-2.5 h-2.5" />
        </span>
      )}
      {(message.isSilent || payload?.silent) && (
        <span title="Sent without sound" className="opacity-75 inline-flex items-center">
          <BellOff className="w-2.5 h-2.5" />
        </span>
      )}
      {message.expiresAt && !payload?.viewOnce && (
        <span title="Auto-expires" className="opacity-75 inline-flex items-center">
          <Clock className="w-2.5 h-2.5" />
        </span>
      )}
      {message.isEdited && <span>edited</span>}
      <span>{formatTime(message.createdAt)}</span>
      {isOwn && (
        <span className="inline-flex items-center">
          {message.status === 'sending' && <Clock className="w-3 h-3 opacity-65" />}
          {message.status === 'sent' && <Check className="w-3.5 h-3.5" />}
          {message.status === 'delivered' && <CheckCheck className="w-3.5 h-3.5" />}
          {message.status === 'read' && (
            <CheckCheck className="w-3.5 h-3.5 text-[var(--tg-tick-read)]" />
          )}
        </span>
      )}
    </span>
  );

  const actionItems = (
    <>
      <button
        type="button"
        onClick={() => {
          onReply(message);
          setMenuOpen(false);
        }}
        className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
      >
        <CornerUpLeft className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Reply
      </button>
      {payload?.text && (
        <button
          type="button"
          onClick={() => {
            handleCopyText();
            setMenuOpen(false);
          }}
          className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
        >
          <Copy className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Copy
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          onForward(message);
          setMenuOpen(false);
        }}
        className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
      >
        <Forward className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Forward
      </button>
      {onStartSelect && (
        <button
          type="button"
          onClick={() => {
            onStartSelect(message);
            setMenuOpen(false);
          }}
          className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
        >
          <CheckSquare className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Select
        </button>
      )}
      <button
        type="button"
        onClick={() => {
          onPin(message);
          setMenuOpen(false);
        }}
        className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
      >
        <Pin className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Pin
      </button>
      {isOwn && payload?.kind === 'text' && (
        <button
          type="button"
          onClick={() => {
            onEdit(message);
            setMenuOpen(false);
          }}
          className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] cursor-pointer transition"
        >
          <Edit3 className="w-[18px] h-[18px] text-[var(--tg-muted)]" /> Edit
        </button>
      )}
      <div className="my-1 border-t border-[var(--tg-border)]" />
      <button
        type="button"
        onClick={() => {
          onDelete(message, 'me');
          setMenuOpen(false);
        }}
        className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] text-amber-500 dark:text-amber-400 cursor-pointer transition"
      >
        <Trash2 className="w-[18px] h-[18px]" /> Delete for Me
      </button>
      {isOwn && (
        <button
          type="button"
          onClick={() => {
            onDelete(message, 'everyone');
            setMenuOpen(false);
          }}
          className="w-full flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl text-[14.5px] font-medium hover:bg-rose-500/15 active:bg-rose-500/15 text-rose-500 dark:text-rose-400 cursor-pointer transition"
        >
          <Trash2 className="w-[18px] h-[18px]" /> Delete for Everyone
        </button>
      )}
    </>
  );

  return (
    <div
      id={`msg-${message.id}`}
      onTouchStart={(e) => {
        if (isBotMsg) return;
        const t = e.touches[0];
        touchStartRef.current = { x: t.clientX, y: t.clientY };
        swipeHapticFiredRef.current = false;
        if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = window.setTimeout(() => {
          openedByLongPressAtRef.current = Date.now();
          triggerHaptic('medium');
          openContextMenuSmart(true);
        }, 380);
      }}
      onTouchMove={(e) => {
        if (isBotMsg || !touchStartRef.current) return;
        const t = e.touches[0];
        const dx = t.clientX - touchStartRef.current.x;
        const dy = Math.abs(t.clientY - touchStartRef.current.y);
        if (Math.abs(dx) > 8 || dy > 8) {
          if (longPressTimerRef.current) {
            window.clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = null;
          }
        }
        if (dx > 12 && dx > dy * 1.4) {
          const clamped = Math.min(60, dx);
          if (clamped > 42 && !swipeHapticFiredRef.current) {
            swipeHapticFiredRef.current = true;
            triggerHaptic('light');
          }
          setSwipeX(clamped);
        }
      }}
      onTouchEnd={() => {
        if (longPressTimerRef.current) {
          window.clearTimeout(longPressTimerRef.current);
          longPressTimerRef.current = null;
        }
        if (swipeX > 42 && !isBotMsg) {
          onReply(message);
        }
        touchStartRef.current = null;
        swipeHapticFiredRef.current = false;
        setSwipeX(0);
      }}
      onClick={() => {
        if (selectionMode && !isBotMsg && onToggleSelect) {
          onToggleSelect(message);
        }
      }}
      style={swipeX > 0 ? { transform: `translate3d(${swipeX}px, 0, 0)` } : undefined}
      className={`tg-msg-row group relative flex items-end gap-1.5 rounded-xl transition-transform duration-150 ease-out ${
        selectionMode && !isBotMsg ? 'cursor-pointer select-none' : ''
      } ${isSelected ? 'bg-[var(--tg-accent)]/18 py-1 px-1.5' : isHighlighted ? 'tg-msg-flash py-1 px-1.5' : ''} ${
        isOwn ? 'justify-end' : 'justify-start'
      } ${isGroupEnd ? 'mb-2.5' : 'mb-[3px]'}`}
    >
      {selectionMode && !isBotMsg && (
        <div className="self-center mr-1 shrink-0">
          <div
            className={`w-5 h-5 rounded-full border-2 flex items-center justify-center transition ${
              isSelected
                ? 'bg-[var(--tg-accent)] border-[var(--tg-accent)] text-white'
                : 'border-[var(--tg-muted)]/60 bg-black/15'
            }`}
          >
            {isSelected && <Check className="w-3 h-3 stroke-[3]" />}
          </div>
        </div>
      )}
      {swipeX > 14 && (
        <div
          style={{
            transform: `translateY(-50%) scale(${Math.min(1, 0.5 + swipeX / 75)})`,
            opacity: Math.min(1, swipeX / 36),
          }}
          className="pointer-events-none absolute -left-8 top-1/2 w-7 h-7 rounded-full bg-black/55 text-white flex items-center justify-center"
        >
          <CornerUpLeft className="w-3.5 h-3.5" />
        </div>
      )}

      <div
        ref={bubbleRef}
        className={`relative max-w-[85%] sm:max-w-[68%] flex flex-col ${
          isOwn ? 'items-end' : 'items-start'
        }`}
      >
        {/* Desktop Hover Quick-Actions Pill */}
        {!isBotMsg && (
          <div
            className={`hidden sm:flex absolute bottom-1 z-10 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-150 items-center gap-1 ${
              isOwn ? '-left-[68px]' : '-right-[68px]'
            }`}
          >
            <button
              type="button"
              onClick={() => onReply(message)}
              title="Reply"
              className="p-1.5 rounded-full bg-[var(--tg-sidebar)]/95 border border-[var(--tg-border)] shadow-md text-[var(--tg-muted)] hover:text-[var(--tg-accent)] cursor-pointer transition"
            >
              <CornerUpLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => openContextMenuSmart(false)}
              title="Reactions & More"
              className="p-1.5 rounded-full bg-[var(--tg-sidebar)]/95 border border-[var(--tg-border)] shadow-md text-[var(--tg-muted)] hover:text-[var(--tg-accent)] cursor-pointer transition"
            >
              <SmilePlus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Telegram Floating Reaction Pill + Menu rendered via Portal (never clipped!) */}
        {menuOpen &&
          !isBotMsg &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              onClick={() => setMenuOpen(false)}
              className="fixed inset-0 z-[90] bg-black/45 backdrop-blur-[4px]"
            >
              <motion.div
                ref={menuPortalRef}
                onClick={(e) => e.stopPropagation()}
                initial={{ opacity: 0, scale: 0.92, y: 6 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                style={{ top: menuPos.top, left: menuPos.left }}
                className={`fixed flex flex-col ${menuPos.alignRight ? 'items-end' : 'items-start'}`}
              >
                {/* Floating Reaction Pill */}
                <div className="flex items-center gap-1 px-2 py-1.5 mb-2 rounded-full tg-glass border border-[var(--tg-border)] shadow-[0_12px_36px_rgba(0,0,0,0.52)]">
                  {REACTION_EMOJIS.map((em) => (
                    <button
                      key={em}
                      type="button"
                      onClick={() => {
                        triggerHaptic('selection');
                        onReact(message, em);
                        setMenuOpen(false);
                      }}
                      className={`text-[22px] leading-none hover:scale-125 active:scale-95 transition-transform cursor-pointer w-9 h-9 flex items-center justify-center rounded-full ${
                        myReaction === em
                          ? 'bg-[var(--tg-accent)]/25 ring-1 ring-[var(--tg-accent)]'
                          : 'hover:bg-[var(--tg-surface)]'
                      }`}
                    >
                      {em}
                    </button>
                  ))}
                </div>

                {/* Floating Telegram Action Menu Card */}
                <div className="w-[235px] rounded-2xl tg-glass text-[var(--tg-text)] border border-[var(--tg-border)] shadow-[0_18px_48px_rgba(0,0,0,0.55)] p-1.5">
                  {actionItems}
                </div>
              </motion.div>
            </div>,
            document.body
          )}

        {/* Authentic Telegram Grouped Bubble (opens menu only on long-press / right-click) */}
        <div
          onContextMenu={(e) => {
            e.preventDefault();
            openedByLongPressAtRef.current = Date.now();
            openContextMenuSmart(true);
          }}
          className={`relative transition-colors ${
            isBorderless
              ? 'p-1 bg-transparent rounded-2xl'
              : isOwn
              ? `px-3 py-1.5 tg-bubble-out rounded-[17px] ${
                  !isGroupStart ? 'rounded-tr-[5px]' : ''
                } ${!isGroupEnd ? 'rounded-br-[5px]' : 'rounded-br-[3px]'}`
              : `px-3 py-1.5 tg-bubble-in rounded-[17px] ${
                  !isGroupStart ? 'rounded-tl-[5px]' : ''
                } ${!isGroupEnd ? 'rounded-bl-[5px]' : 'rounded-bl-[3px]'}`
          }`}
        >
          {/* Seamless Telegram Curved Bubble Tail */}
          {!isBorderless && isGroupEnd && (
            <svg
              viewBox="0 0 11 20"
              width="11"
              height="20"
              className={`absolute bottom-0 pointer-events-none ${
                isOwn
                  ? '-right-[7px] text-[var(--tg-bubble-out-tail)]'
                  : '-left-[7px] -scale-x-100 text-[var(--tg-bubble-in)]'
              }`}
            >
              <path
                fill="currentColor"
                d="M0 20c5.5 0 9.5-3.2 11-8.5C9 15 5 17 0 17v3z"
              />
            </svg>
          )}

          {/* Group Sender Name */}
          {!isOwn && senderName && (
            <div
              style={{ color: groupSenderColor(senderName) }}
              className="text-[12px] font-semibold mb-0.5 leading-snug"
            >
              {senderName}
            </div>
          )}

          {/* Forwarded Label */}
          {payload?.forwardedFrom && (
            <div className="text-[11.5px] font-medium italic text-[var(--tg-accent)] mb-1 flex items-center gap-1">
              <Forward className="w-3 h-3" /> Forwarded from {payload.forwardedFrom}
            </div>
          )}

          {/* Telegram Reply Quote Box */}
          {payload?.replyPreview && (
            <button
              type="button"
              onClick={() => payload.replyToId && onJumpToMessage(payload.replyToId)}
              className={`mb-1.5 pl-2.5 pr-2.5 py-1 rounded-lg border-l-[3px] border-[var(--tg-accent)] text-[11.5px] text-left w-full cursor-pointer transition ${
                isOwn
                  ? 'bg-[#4FAE4E]/15 hover:bg-[#4FAE4E]/22 dark:bg-black/20 dark:hover:bg-black/30'
                  : 'bg-[var(--tg-accent)]/10 hover:bg-[var(--tg-accent)]/18'
              }`}
            >
              <div className="font-semibold text-[var(--tg-accent)]">
                @{payload.replyPreview.senderUsername}
              </div>
              <div className="opacity-80 truncate max-w-[240px]">
                {formatPreviewText(payload.replyPreview.snippet)}
              </div>
            </button>
          )}

          {message.decryptionError ? (
            <div className="flex items-center gap-2 text-xs text-rose-500 dark:text-rose-400 py-1">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>{message.decryptionError}</span>
            </div>
          ) : !payload ? (
            <div className="flex items-center gap-1.5 text-xs text-[var(--tg-muted)] italic">
              <Lock className="w-3.5 h-3.5" /> Decrypting...
            </div>
          ) : (
            <>
              {/* Animated Sticker */}
              {payload.kind === 'sticker' && tenorStickerUrl && (
                <img
                  src={tenorStickerUrl}
                  alt="Sticker"
                  draggable={false}
                  onContextMenu={(e) => e.preventDefault()}
                  className="w-40 h-40 object-contain drop-shadow-md select-none"
                />
              )}

              {/* Animated GIF */}
              {payload.kind === 'gif' && tenorGifUrl && (
                <div className="relative mb-1 rounded-xl overflow-hidden">
                  <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/65 text-[9px] font-bold tracking-widest text-white">
                    GIF
                  </span>
                  <img
                    src={tenorGifUrl}
                    alt={payload.gifTitle ?? 'GIF'}
                    draggable={false}
                    onContextMenu={(e) => e.preventDefault()}
                    className="max-w-[260px] max-h-60 rounded-xl object-cover"
                  />
                </div>
              )}

              {((payload.kind === 'sticker' && !tenorStickerUrl) ||
                (payload.kind === 'gif' && !tenorGifUrl)) && (
                <div className="text-xs italic text-[var(--tg-muted)] px-1 py-0.5">
                  [{payload.kind === 'sticker' ? 'Sticker' : payload.gifTitle ?? 'GIF'}]
                </div>
              )}

              {/* Encrypted Image */}
              {payload.kind === 'image' && (
                <div className="mb-1">
                  {mediaUrl ? (
                    <img
                      src={mediaUrl}
                      alt={mediaMeta?.fileName ?? 'Encrypted media'}
                      draggable={false}
                      onContextMenu={(e) => e.preventDefault()}
                      onClick={() => !selectionMode && onOpenLightbox(mediaUrl, mediaMeta?.fileName ?? 'Image')}
                      className="max-h-72 max-w-full rounded-xl object-cover cursor-zoom-in"
                    />
                  ) : (
                    <div className="w-52 h-36 rounded-xl bg-black/15 flex items-center justify-center text-xs text-[var(--tg-muted)]">
                      {mediaLoading ? 'Decrypting AES-256 image...' : 'Image unavailable'}
                    </div>
                  )}
                </div>
              )}

              {/* Encrypted Video */}
              {payload.kind === 'video' && (
                <div className="mb-1">
                  {mediaUrl ? (
                    <video
                      src={mediaUrl}
                      controls
                      controlsList="nodownload"
                      onContextMenu={(e) => e.preventDefault()}
                      className="max-h-72 max-w-full rounded-xl"
                    />
                  ) : (
                    <div className="w-56 h-36 rounded-xl bg-black/15 flex items-center justify-center text-xs text-[var(--tg-muted)]">
                      {mediaLoading ? 'Decrypting video...' : 'Video unavailable'}
                    </div>
                  )}
                </div>
              )}

              {/* Interactive Telegram Voice Note Waveform */}
              {payload.kind === 'voice' && (
                <div className="flex items-center gap-2.5 min-w-[225px] py-1">
                  <button
                    type="button"
                    disabled={!mediaUrl}
                    onClick={toggleVoicePlay}
                    className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50 transition active:scale-95 ${
                      isOwn
                        ? 'bg-[#4FAE4E] dark:bg-[#4EA4F6] text-white'
                        : 'bg-[var(--tg-accent)] text-white'
                    }`}
                  >
                    {audioPlaying ? (
                      <Pause className="w-4 h-4 fill-current" />
                    ) : (
                      <Play className="w-4 h-4 fill-current ml-0.5" />
                    )}
                  </button>
                  <div className="flex-1">
                    <div
                      onClick={(e) => {
                        if (!audioRef.current || !Number.isFinite(audioRef.current.duration) || audioRef.current.duration <= 0) {
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                        audioRef.current.currentTime = ratio * audioRef.current.duration;
                        setAudioCurrentSec(audioRef.current.currentTime);
                        setAudioProgress(ratio);
                      }}
                      className="flex items-end gap-[2.5px] h-6 cursor-pointer py-0.5"
                      title="Click to seek"
                    >
                      {WAVEFORM_BARS.map((h, i) => {
                        const barPct = (i + 1) / WAVEFORM_BARS.length;
                        const activeBar = audioProgress > 0 && audioProgress >= barPct - 0.04;
                        return (
                          <span
                            key={i}
                            className={`w-[3px] rounded-full transition-colors duration-150 ${
                              activeBar
                                ? isOwn
                                  ? 'bg-[#4FAE4E] dark:bg-[#7CC4FF]'
                                  : 'bg-[var(--tg-accent)]'
                                : isOwn
                                ? 'bg-[#4FAE4E]/35 dark:bg-white/30'
                                : 'bg-[var(--tg-accent)]/30'
                            }`}
                            style={{ height: `${h}%` }}
                          />
                        );
                      })}
                    </div>
                    <div
                      className={`text-[10.5px] mt-1 tabular-nums ${
                        isOwn ? 'text-[var(--tg-bubble-out-meta)]' : 'text-[var(--tg-muted)]'
                      }`}
                    >
                      {audioPlaying
                        ? formatAudioSec(audioCurrentSec)
                        : mediaMeta?.durationSec
                        ? formatAudioSec(mediaMeta.durationSec)
                        : '0:00'}{' '}
                      • E2EE
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={cycleVoiceSpeed}
                    className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold cursor-pointer transition ${
                      isOwn
                        ? 'bg-black/10 dark:bg-white/15 hover:bg-black/20'
                        : 'bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)]'
                    }`}
                    title="Playback speed"
                  >
                    {playbackRate}x
                  </button>
                </div>
              )}

              {/* Encrypted Document / File */}
              {payload.kind === 'file' && mediaMeta && (
                <button
                  type="button"
                  onClick={handleDownloadFile}
                  className="flex items-center gap-3 p-2 rounded-xl bg-black/8 dark:bg-black/20 hover:bg-black/14 transition text-left w-full cursor-pointer mb-1"
                >
                  <div className="w-10 h-10 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shrink-0">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-semibold truncate">{mediaMeta.fileName}</div>
                    <div className="text-[10.5px] opacity-75">
                      {formatBytes(mediaMeta.sizeBytes)} • AES-256-GCM
                    </div>
                  </div>
                  <Download className="w-4 h-4 opacity-70 shrink-0" />
                </button>
              )}

              {/* Encrypted Group Poll */}
              {payload.kind === 'poll' && payload.poll && (() => {
                const poll = payload.poll;
                const optionCounts = new Array<number>(poll.options.length).fill(0);
                let totalVoters = 0;
                for (const val of Object.values(message.reactions ?? {})) {
                  if (!val || !val.startsWith('poll:')) continue;
                  totalVoters += 1;
                  const picks = val
                    .slice(5)
                    .split(',')
                    .map((n) => Number(n));
                  for (const p of picks) {
                    if (Number.isInteger(p) && p >= 0 && p < optionCounts.length) {
                      optionCounts[p] += 1;
                    }
                  }
                }
                const toggleOption = (idx: number) => {
                  if (selectionMode || !onVotePoll) return;
                  let next: number[];
                  if (poll.allowsMultiple) {
                    const copy = new Set(myPollSelection);
                    if (copy.has(idx)) copy.delete(idx);
                    else copy.add(idx);
                    next = Array.from(copy);
                  } else {
                    next = myPollSelection.has(idx) ? [] : [idx];
                  }
                  onVotePoll(message, next);
                };

                return (
                  <div className="min-w-[235px] sm:min-w-[265px] py-0.5 space-y-2">
                    <div className="flex items-start gap-2">
                      <BarChart2 className="w-4 h-4 text-[var(--tg-accent)] shrink-0 mt-0.5" />
                      <div>
                        <div className="text-[14.5px] font-semibold leading-snug">
                          {poll.question}
                        </div>
                        <div className="text-[10.5px] opacity-70 mt-0.5">
                          {poll.anonymous ? 'Anonymous Poll' : 'Group Poll'}
                          {poll.allowsMultiple ? ' • Multiple choice' : ''}
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      {poll.options.map((opt, idx) => {
                        const count = optionCounts[idx] ?? 0;
                        const pct = totalVoters > 0 ? Math.round((count / totalVoters) * 100) : 0;
                        const picked = myPollSelection.has(idx);
                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleOption(idx);
                            }}
                            className={`relative w-full text-left px-3 py-2 rounded-xl overflow-hidden border transition cursor-pointer ${
                              picked
                                ? 'border-[var(--tg-accent)] bg-[var(--tg-accent)]/12'
                                : 'border-[var(--tg-border)] bg-black/10 hover:bg-black/15'
                            }`}
                          >
                            <div
                              className="absolute inset-y-0 left-0 bg-[var(--tg-accent)]/22 transition-all duration-300 pointer-events-none"
                              style={{ width: `${pct}%` }}
                            />
                            <div className="relative z-10 flex items-center justify-between gap-2 text-xs">
                              <span className="flex items-center gap-2 min-w-0 font-medium">
                                <span
                                  className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                                    picked
                                      ? 'bg-[var(--tg-accent)] border-[var(--tg-accent)] text-white'
                                      : 'border-current/40'
                                  }`}
                                >
                                  {picked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                                </span>
                                <span className="truncate">{opt}</span>
                              </span>
                              {totalVoters > 0 && (
                                <span className="text-[11px] font-semibold tabular-nums shrink-0 opacity-85">
                                  {pct}%
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <div className="text-[10.5px] opacity-70">
                      {totalVoters === 0
                        ? 'No votes yet — tap an option to vote'
                        : `${totalVoters} ${totalVoters === 1 ? 'vote' : 'votes'}`}
                    </div>
                  </div>
                );
              })()}

              {/* Pending Scheduled Banner (visible only to sender until scheduled time) */}
              {message.scheduledFor && new Date(message.scheduledFor).getTime() > Date.now() && (
                <div className="mb-1.5 px-2.5 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-between gap-2 text-[11px] text-amber-300">
                  <span className="inline-flex items-center gap-1 font-medium">
                    <CalendarClock className="w-3.5 h-3.5 shrink-0" />
                    Scheduled: {new Date(message.scheduledFor).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {onDispatchScheduled && (
                      <button
                        type="button"
                        onClick={() => onDispatchScheduled(message)}
                        className="px-2 py-0.5 rounded bg-[var(--tg-accent)] text-white text-[10px] font-bold cursor-pointer"
                      >
                        Send Now
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDelete(message, 'everyone')}
                      className="px-2 py-0.5 rounded bg-rose-500/25 text-rose-300 text-[10px] font-bold cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {/* Text Message with Telegram Inline Timestamp */}
              {payload.text && (
                <div className="text-[14.5px] leading-[1.38] whitespace-pre-wrap break-words after:content-[''] after:block after:clear-both">
                  {payload.text.startsWith('🔒 ') ? (
                    <span className="inline-flex items-center gap-1.5 italic text-[13px] opacity-80">
                      <Lock className="w-3.5 h-3.5 shrink-0 opacity-85" />
                      <span>
                        {payload.text
                          .replace(/^🔒\s*/, '')
                          .replace(/\s*\(Forward Secrecy\)$/i, '')}
                      </span>
                    </span>
                  ) : (
                    renderSafeText(payload.text, { isOwn, onMentionClick })
                  )}
                  {isPureText && !payload.recoveryKit && (
                    <span className="float-right ml-2.5 mt-1">{metaBadge}</span>
                  )}
                </div>
              )}

              {/* Personal Zero-Knowledge Recovery Kit (Bot Card) */}
              {payload.kind === 'recovery' && payload.recoveryKit && (
                <div className="mt-2.5 p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-amber-400 flex items-center gap-1.5">
                      <KeyRound className="w-3.5 h-3.5" /> 12-Word Recovery Phrase
                    </span>
                    <button
                      type="button"
                      onClick={() => setRecoveryVisible((v) => !v)}
                      className="px-2 py-0.5 rounded-lg bg-[var(--tg-surface)] text-[10.5px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Eye className="w-3 h-3" /> {recoveryVisible ? 'Hide' : 'Reveal'}
                    </button>
                  </div>

                  {recoveryVisible ? (
                    <div className="grid grid-cols-3 gap-1.5">
                      {payload.recoveryKit.phrase.split(' ').map((word, idx) => (
                        <div
                          key={idx}
                          className="px-2 py-1 rounded-lg bg-[var(--tg-sidebar)] border border-[var(--tg-border)] text-[11px] font-mono truncate"
                        >
                          <span className="opacity-55 mr-1">{idx + 1}.</span>
                          {word}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setRecoveryVisible(true)}
                      className="w-full py-2.5 rounded-xl bg-black/25 hover:bg-black/35 text-[11.5px] font-semibold text-amber-200 cursor-pointer transition"
                    >
                      Tap to reveal your 12-word recovery phrase
                    </button>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(payload.recoveryKit!.phrase);
                        setRecoveryCopied(true);
                        window.setTimeout(() => setRecoveryCopied(false), 2000);
                      }}
                      className="flex-1 py-1.5 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-[11px] font-semibold cursor-pointer"
                    >
                      {recoveryCopied ? 'Copied!' : 'Copy Phrase'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadOpkeyFile(
                          payload.recoveryKit!.username,
                          payload.recoveryKit!.opkeyContent
                        )
                      }
                      className="flex-1 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-[11px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                    >
                      <Download className="w-3 h-3" /> Download .opkey
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {(!isPureText || Boolean(payload.recoveryKit)) && (
            <div className={`flex justify-end mt-1 ${isBorderless ? 'ml-auto w-fit' : ''}`}>
              {metaBadge}
            </div>
          )}
        </div>

        {/* Reactions Row */}
        {Object.keys(reactionCounts).length > 0 && (
          <div className="flex flex-wrap gap-1 mt-1">
            {Object.entries(reactionCounts).map(([emoji, count]) => (
              <button
                key={emoji}
                type="button"
                onClick={() => onReact(message, emoji)}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs shadow-sm cursor-pointer transition tabular-nums ${
                  myReaction === emoji
                    ? 'bg-[var(--tg-accent)] text-white font-semibold'
                    : 'bg-[var(--tg-sidebar)]/95 border border-[var(--tg-border)] hover:border-[var(--tg-accent)]'
                }`}
              >
                <span>{emoji}</span>
                {count > 1 && <span className="text-[10.5px] opacity-90">{count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export const MessageBubble = React.memo(
  MessageBubbleComponent,
  (prev, next) =>
    prev.message === next.message &&
    prev.isOwn === next.isOwn &&
    prev.isGroupStart === next.isGroupStart &&
    prev.isGroupEnd === next.isGroupEnd &&
    prev.isHighlighted === next.isHighlighted &&
    prev.peerDisplayName === next.peerDisplayName &&
    prev.senderName === next.senderName &&
    prev.selectionMode === next.selectionMode &&
    prev.isSelected === next.isSelected
);
