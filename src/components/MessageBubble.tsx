import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  Download,
  Edit3,
  FileText,
  Flame,
  Forward,
  Lock,
  Pause,
  Pin,
  Play,
  ShieldAlert,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { decryptMediaBytes } from '../lib/crypto';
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

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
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

export function renderSafeText(
  text: string,
  options?: { isOwn?: boolean; onMentionClick?: (username: string) => void }
): React.ReactNode {
  const urlRegex = /(https?:\/\/[^\s<>"']+)/g;
  const parts = text.split(urlRegex);
  const mentionClass = options?.isOwn
    ? 'inline text-[#166534] dark:text-[#7CC4FF] font-semibold hover:underline cursor-pointer'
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
              className="underline decoration-sky-300/60 hover:text-sky-300 break-all"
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
        {renderTextWithMentions(part, `p${idx}`, mentionClass, options?.onMentionClick)}
      </React.Fragment>
    );
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isSafeTenorProxyUrl(url?: string): boolean {
  return Boolean(url && url.startsWith('/api/media/tenor-asset?url='));
}

export const MessageBubble: React.FC<MessageBubbleProps> = ({
  message,
  isOwn,
  isGroupStart,
  isGroupEnd,
  isHighlighted,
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState<1 | 1.5 | 2>(1);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const [swipeX, setSwipeX] = useState(0);
  const isBotMsg = message.senderId === 'outpostchat-bot';

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutside = (e: MouseEvent | TouchEvent) => {
      if (bubbleRef.current && !bubbleRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('touchstart', closeOnOutside, { passive: true });
    return () => {
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('touchstart', closeOnOutside);
    };
  }, [menuOpen]);

  const payload = message.decrypted;
  const mediaMeta = payload?.media;

  useEffect(() => {
    if (!mediaMeta || mediaUrl) return;
    let cancelled = false;
    let objectUrl: string | null = null;

    const loadMedia = async () => {
      setMediaLoading(true);
      try {
        const { signedUrl } = await apiFetch<{ signedUrl: string }>(
          '/api/media/download-url',
          {
            method: 'POST',
            body: JSON.stringify({ storagePath: mediaMeta.storagePath }),
          }
        );
        const resp = await fetch(signedUrl, { credentials: 'same-origin' });
        if (!resp.ok) throw new Error('Download failed');
        const encryptedArr = new Uint8Array(await resp.arrayBuffer());
        const plainArr = await decryptMediaBytes(
          encryptedArr,
          mediaMeta.fileKeyBase64,
          mediaMeta.fileIvBase64
        );
        const blob = new Blob([new Uint8Array(plainArr)], {
          type: mediaMeta.mimeType || 'application/octet-stream',
        });
        objectUrl = URL.createObjectURL(blob);
        if (!cancelled) {
          setMediaUrl(objectUrl);
        } else {
          URL.revokeObjectURL(objectUrl);
        }
      } catch {
        // Leave media unloaded on error
      } finally {
        if (!cancelled) setMediaLoading(false);
      }
    };

    if (
      payload?.kind === 'image' ||
      payload?.kind === 'video' ||
      payload?.kind === 'voice'
    ) {
      void loadMedia();
    }

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mediaMeta, payload?.kind, mediaUrl]);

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
        const resp = await fetch(signedUrl, { credentials: 'same-origin' });
        const encryptedArr = new Uint8Array(await resp.arrayBuffer());
        const plainArr = await decryptMediaBytes(
          encryptedArr,
          mediaMeta.fileKeyBase64,
          mediaMeta.fileIvBase64
        );
        const blob = new Blob([new Uint8Array(plainArr)], {
          type: mediaMeta.mimeType || 'application/octet-stream',
        });
        url = URL.createObjectURL(blob);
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

  const toggleVoicePlay = () => {
    if (!mediaUrl) return;
    if (!audioRef.current) {
      audioRef.current = new Audio(mediaUrl);
      audioRef.current.playbackRate = playbackRate;
      audioRef.current.onended = () => setAudioPlaying(false);
    }
    if (audioPlaying) {
      audioRef.current.pause();
      setAudioPlaying(false);
    } else {
      audioRef.current.playbackRate = playbackRate;
      void audioRef.current.play();
      setAudioPlaying(true);
    }
  };

  const cycleVoiceSpeed = () => {
    const next: 1 | 1.5 | 2 = playbackRate === 1 ? 1.5 : playbackRate === 1.5 ? 2 : 1;
    setPlaybackRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  };

  const reactionCounts = Object.values(message.reactions ?? {}).reduce<Record<string, number>>(
    (acc, emoji) => {
      acc[emoji] = (acc[emoji] ?? 0) + 1;
      return acc;
    },
    {}
  );
  const myReaction = currentUserId ? message.reactions?.[currentUserId] : undefined;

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
      className={`inline-flex items-center gap-1 text-[10.5px] leading-none select-none ${
        isBorderless
          ? 'px-2 py-0.5 rounded-full bg-black/50 text-white'
          : isOwn
          ? 'text-white/70 dark:text-[#8FB4D8]'
          : 'text-[var(--tg-muted)]'
      }`}
    >
      {payload?.viewOnce && (
        <span title="View-Once" className="text-amber-400 inline-flex items-center">
          <Flame className="w-2.5 h-2.5" />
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
          {message.status === 'sending' && <Clock className="w-3 h-3 opacity-60" />}
          {message.status === 'sent' && <Check className="w-3.5 h-3.5" />}
          {message.status === 'delivered' && <CheckCheck className="w-3.5 h-3.5" />}
          {message.status === 'read' && (
            <CheckCheck className="w-3.5 h-3.5 text-[var(--tg-tick-read)]" />
          )}
        </span>
      )}
    </span>
  );

  return (
    <div
      id={`msg-${message.id}`}
      onTouchStart={(e) => {
        if (isBotMsg) return;
        const t = e.touches[0];
        touchStartRef.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchMove={(e) => {
        if (isBotMsg || !touchStartRef.current) return;
        const t = e.touches[0];
        const dx = t.clientX - touchStartRef.current.x;
        const dy = Math.abs(t.clientY - touchStartRef.current.y);
        if (dx > 10 && dx > dy * 1.4) {
          setSwipeX(Math.min(56, dx));
        }
      }}
      onTouchEnd={() => {
        if (swipeX > 42 && !isBotMsg) {
          onReply(message);
        }
        touchStartRef.current = null;
        setSwipeX(0);
      }}
      style={swipeX > 0 ? { transform: `translate3d(${swipeX}px, 0, 0)` } : undefined}
      className={`group relative flex items-end gap-1.5 rounded-xl transition-transform duration-150 ease-out ${
        isHighlighted ? 'bg-[var(--tg-accent)]/20 py-1 px-1' : ''
      } ${isOwn ? 'justify-end' : 'justify-start'} ${isGroupEnd ? 'mb-2' : 'mb-[3px]'}`}
    >
      {swipeX > 16 && (
        <div className="pointer-events-none absolute -left-7 top-1/2 -translate-y-1/2">
          <CornerUpLeft className="w-4 h-4 text-[var(--tg-accent)]" />
        </div>
      )}

      <div
        ref={bubbleRef}
        className={`relative max-w-[84%] sm:max-w-[68%] flex flex-col ${
          isOwn ? 'items-end' : 'items-start'
        }`}
      >
        {/* Desktop Hover Actions */}
        {!isBotMsg && (
          <div
            className={`hidden sm:flex absolute top-1 z-10 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition items-center gap-1 ${
              isOwn ? '-left-16' : '-right-16'
            }`}
          >
            <button
              type="button"
              onClick={() => onReply(message)}
              title="Reply"
              className="p-1.5 rounded-full bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow hover:text-[var(--tg-accent)] cursor-pointer"
            >
              <CornerUpLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              title="Actions & Reactions"
              className="p-1.5 rounded-full bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow hover:text-[var(--tg-accent)] cursor-pointer"
            >
              <SmilePlus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Context & Reaction Menu */}
        {menuOpen && !isBotMsg && (
          <div
            onMouseLeave={() => setMenuOpen(false)}
            className={`absolute bottom-full mb-1.5 z-30 rounded-2xl bg-[var(--tg-sidebar)]/95 backdrop-blur-xl border border-[var(--tg-border)] shadow-[0_14px_40px_rgba(0,0,0,0.45)] p-1.5 min-w-[220px] ${
              isOwn ? 'right-0' : 'left-0'
            }`}
          >
            <div className="flex items-center justify-between gap-1 px-1.5 py-1.5 mb-1 border-b border-[var(--tg-border)]">
              {REACTION_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => {
                    onReact(message, em);
                    setMenuOpen(false);
                  }}
                  className={`text-base hover:scale-125 active:scale-95 transition-transform cursor-pointer w-7 h-7 flex items-center justify-center rounded-full ${
                    myReaction === em ? 'bg-[var(--tg-accent)]/25 ring-1 ring-[var(--tg-accent)]/50' : 'hover:bg-[var(--tg-surface)]'
                  }`}
                >
                  {em}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                onReply(message);
                setMenuOpen(false);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
            >
              <CornerUpLeft className="w-3.5 h-3.5" /> Reply
            </button>
            <button
              type="button"
              onClick={() => {
                onForward(message);
                setMenuOpen(false);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
            >
              <Forward className="w-3.5 h-3.5" /> Forward
            </button>
            <button
              type="button"
              onClick={() => {
                onPin(message);
                setMenuOpen(false);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
            >
              <Pin className="w-3.5 h-3.5" /> Pin in Chat
            </button>
            {isOwn && payload?.kind === 'text' && (
              <button
                type="button"
                onClick={() => {
                  onEdit(message);
                  setMenuOpen(false);
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" /> Edit
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onDelete(message, 'me');
                setMenuOpen(false);
              }}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] text-amber-400 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete for Me
            </button>
            {isOwn && (
              <button
                type="button"
                onClick={() => {
                  onDelete(message, 'everyone');
                  setMenuOpen(false);
                }}
                className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs hover:bg-rose-500/15 text-rose-400 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete for Everyone
              </button>
            )}
          </div>
        )}

        {/* Authentic Telegram Grouped Bubble */}
        <div
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('a, button, img, video')) return;
            setMenuOpen((v) => !v);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenuOpen((v) => !v);
          }}
          className={`relative transition-colors ${
            isBorderless
              ? 'p-1 bg-transparent rounded-2xl'
              : isOwn
              ? `px-3 py-1.5 tg-bubble-out rounded-[18px] ${
                  !isGroupStart ? 'rounded-tr-[6px]' : ''
                } ${!isGroupEnd ? 'rounded-br-[6px]' : 'rounded-br-[2px]'}`
              : `px-3 py-1.5 bg-[var(--tg-bubble-in)] border border-[var(--tg-border)] rounded-[18px] ${
                  !isGroupStart ? 'rounded-tl-[6px]' : ''
                } ${!isGroupEnd ? 'rounded-bl-[6px]' : 'rounded-bl-[2px]'}`
          } shadow-[0_1px_2px_rgba(0,0,0,0.18)]`}
        >
          {/* Telegram Bubble Corner Tail */}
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

          {/* Forwarded Label */}
          {payload?.forwardedFrom && (
            <div className="text-[11px] font-medium italic text-[var(--tg-accent)] mb-1 flex items-center gap-1">
              <Forward className="w-3 h-3" /> Forwarded from {payload.forwardedFrom}
            </div>
          )}

          {/* Reply Quote (clickable to jump to original message) */}
          {payload?.replyPreview && (
            <button
              type="button"
              onClick={() => payload.replyToId && onJumpToMessage(payload.replyToId)}
              className="mb-1.5 pl-2.5 pr-2 py-1 rounded-lg bg-black/15 hover:bg-black/25 border-l-2 border-[var(--tg-accent)] text-[11px] text-left w-full cursor-pointer transition"
            >
              <div className="font-semibold text-[var(--tg-accent)]">
                @{payload.replyPreview.senderUsername}
              </div>
              <div className="text-[var(--tg-muted)] truncate max-w-[230px]">
                {payload.replyPreview.snippet}
              </div>
            </button>
          )}

          {message.decryptionError ? (
            <div className="flex items-center gap-2 text-xs text-rose-400 py-1">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>{message.decryptionError}</span>
            </div>
          ) : !payload ? (
            <div className="flex items-center gap-1.5 text-xs text-[var(--tg-muted)] italic">
              <Lock className="w-3.5 h-3.5" /> Decrypting...
            </div>
          ) : (
            <>
              {/* Fetched Animated Sticker */}
              {payload.kind === 'sticker' && tenorStickerUrl && (
                <img
                  src={tenorStickerUrl}
                  alt="Sticker"
                  draggable={false}
                  onContextMenu={(e) => e.preventDefault()}
                  className="w-40 h-40 object-contain drop-shadow-md select-none"
                />
              )}

              {/* Fetched Animated GIF */}
              {payload.kind === 'gif' && tenorGifUrl && (
                <div className="relative mb-1 rounded-xl overflow-hidden">
                  <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/55 text-[9px] font-bold tracking-widest text-white">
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
                      onClick={() => onOpenLightbox(mediaUrl, mediaMeta?.fileName ?? 'Image')}
                      className="max-h-72 max-w-full rounded-xl object-cover cursor-zoom-in border border-white/10"
                    />
                  ) : (
                    <div className="w-52 h-36 rounded-xl bg-black/20 flex items-center justify-center text-xs text-[var(--tg-muted)]">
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
                      className="max-h-72 max-w-full rounded-xl border border-white/10"
                    />
                  ) : (
                    <div className="w-56 h-36 rounded-xl bg-black/20 flex items-center justify-center text-xs text-[var(--tg-muted)]">
                      {mediaLoading ? 'Decrypting video...' : 'Video unavailable'}
                    </div>
                  )}
                </div>
              )}

              {/* Encrypted Voice Note with 1x/1.5x/2x Speed Toggle */}
              {payload.kind === 'voice' && (
                <div className="flex items-center gap-2.5 min-w-[220px] py-1">
                  <button
                    type="button"
                    disabled={!mediaUrl}
                    onClick={toggleVoicePlay}
                    className="w-10 h-10 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {audioPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
                  </button>
                  <div className="flex-1">
                    <div className="flex items-end gap-0.5 h-5">
                      {[35, 65, 90, 45, 80, 55, 95, 40, 75, 50, 85, 60, 40, 70].map((h, i) => (
                        <span
                          key={i}
                          className={`w-1 rounded-full transition-all ${
                            audioPlaying ? 'bg-sky-300 animate-pulse' : 'bg-[var(--tg-accent)]/70'
                          }`}
                          style={{ height: `${h}%` }}
                        />
                      ))}
                    </div>
                    <div className="text-[10px] text-[var(--tg-muted)] mt-1">
                      {mediaMeta?.durationSec ? `${mediaMeta.durationSec}s` : 'Voice'} • E2EE
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={cycleVoiceSpeed}
                    className="px-2 py-0.5 rounded-full bg-black/20 hover:bg-black/35 text-[10px] font-bold cursor-pointer"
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
                  className="flex items-center gap-3 p-2 rounded-xl bg-black/15 hover:bg-black/25 transition text-left w-full cursor-pointer mb-1"
                >
                  <div className="w-10 h-10 rounded-xl bg-[var(--tg-accent)]/20 text-[var(--tg-accent)] flex items-center justify-center shrink-0">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-semibold truncate">{mediaMeta.fileName}</div>
                    <div className="text-[10px] text-[var(--tg-muted)]">
                      {formatBytes(mediaMeta.sizeBytes)} • AES-256-GCM
                    </div>
                  </div>
                  <Download className="w-4 h-4 text-[var(--tg-muted)] shrink-0" />
                </button>
              )}

              {/* Text Message with Telegram Inline Timestamp */}
              {payload.text && (
                <div className="text-[14.5px] leading-[1.38] whitespace-pre-wrap break-words">
                  {renderSafeText(payload.text, { isOwn, onMentionClick })}
                  {isPureText && <span className="float-right ml-2.5 mt-1.5">{metaBadge}</span>}
                </div>
              )}
            </>
          )}

          {!isPureText && (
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
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border shadow-sm cursor-pointer transition tabular-nums ${
                  myReaction === emoji
                    ? 'bg-[var(--tg-accent)]/20 border-[var(--tg-accent)]/70 text-[var(--tg-text)] font-semibold'
                    : 'bg-[var(--tg-sidebar)] border-[var(--tg-border)] hover:border-[var(--tg-accent)]'
                }`}
              >
                <span>{emoji}</span>
                {count > 1 && <span className="text-[10px] opacity-80">{count}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
