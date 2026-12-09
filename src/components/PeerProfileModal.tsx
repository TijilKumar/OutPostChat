import React, { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  Ban,
  Bell,
  BellOff,
  Check,
  Clock,
  Copy,
  FileText,
  Film,
  Lock,
  MessageCircle,
  Mic,
  Phone,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { isPeerKeyVerifiedLocally } from '../lib/keyPinning';
import { useAppStore } from '../store/useAppStore';
import type { ChatMessage, ConversationSummary, PublicUser } from '../types';
import { Avatar } from './Avatar';
import { renderSafeText } from './MessageBubble';
import { isOfficialAccount, isVerifiedAccount, VerifiedBadge } from './VerifiedBadge';

export interface PeerInfoProps {
  conversation: ConversationSummary;
  isOnline: boolean;
  messages: ChatMessage[];
  onClose: () => void;
  onMessage?: () => void;
  onStartCall: (convId: string, peer: PublicUser) => void;
  onOpenSearch: () => void;
  onOpenSafety: () => void;
  onSetDisappearingTimer: (seconds: number) => void;
  onJumpToMessage: (messageId: string) => void;
  onOpenLightbox: (url: string, title: string) => void;
  onMentionClick?: (username: string) => void;
  isDesktopDocked?: boolean;
}

function formatLastSeen(iso: string): string {
  try {
    const dt = new Date(iso);
    const diffMs = Date.now() - dt.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 2) return 'last seen just now';
    if (diffMin < 60) return `last seen ${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `last seen ${diffHr}h ago`;
    return `last seen ${dt.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  } catch {
    return 'last seen recently';
  }
}

function formatTimerLabel(seconds: number): string {
  if (!seconds) return '36h Auto-Wipe (Default)';
  if (seconds < 60) return `${seconds} seconds`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes`;
  return `${Math.round(seconds / 3600)} hours`;
}

export const PeerInfoBody: React.FC<PeerInfoProps> = ({
  conversation,
  isOnline,
  messages,
  onClose,
  onMessage,
  onStartCall,
  onOpenSearch,
  onOpenSafety,
  onSetDisappearingTimer,
  onJumpToMessage,
  onOpenLightbox,
  onMentionClick,
  isDesktopDocked = false,
}) => {
  const peer = conversation.peer;
  const user = useAppStore((s) => s.user);
  const mutedConvIds = useAppStore((s) => s.mutedConvIds);
  const keyChangesByPeerId = useAppStore((s) => s.keyChangesByPeerId);
  const verifiedPinsVersion = useAppStore((s) => s.verifiedPinsVersion);
  const toggleMuteConversation = useAppStore((s) => s.toggleMuteConversation);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const pushToast = useAppStore((s) => s.pushToast);
  const [blockBusy, setBlockBusy] = useState(false);

  const handleToggleBlock = async () => {
    if (conversation.isBot || conversation.isGroup || blockBusy) return;
    const nextAction = conversation.isBlockedByMe ? 'unblock' : 'block';
    setBlockBusy(true);
    try {
      await apiFetch('/api/users/block', {
        method: 'POST',
        body: JSON.stringify({ userId: peer.id, action: nextAction }),
      });
      upsertConversation({ ...conversation, isBlockedByMe: nextAction === 'block' });
      pushToast(
        nextAction === 'block'
          ? `Blocked @${peer.username} — cannot message or call you`
          : `Unblocked @${peer.username}`,
        nextAction === 'block' ? 'warning' : 'success'
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Block update failed', 'danger');
    } finally {
      setBlockBusy(false);
    }
  };

  const isMuted = Boolean(mutedConvIds[conversation.id]);
  const isKeyChanged = Boolean(keyChangesByPeerId[peer.id]);
  const isKeyVerified = Boolean(
    user &&
      !conversation.isBot &&
      !isKeyChanged &&
      verifiedPinsVersion >= 0 &&
      isPeerKeyVerifiedLocally(user.id, peer)
  );
  const [copiedUser, setCopiedUser] = useState(false);
  const [timerPickerOpen, setTimerPickerOpen] = useState(false);
  const [sharedTab, setSharedTab] = useState<'media' | 'files' | 'voice'>('media');

  const { mediaMsgs, fileMsgs, voiceMsgs } = useMemo(() => {
    const media: ChatMessage[] = [];
    const files: ChatMessage[] = [];
    const voice: ChatMessage[] = [];
    for (const m of messages) {
      const k = m.decrypted?.kind;
      if (k === 'image' || k === 'video' || k === 'gif' || k === 'sticker') {
        media.push(m);
      } else if (k === 'file') {
        files.push(m);
      } else if (k === 'voice') {
        voice.push(m);
      }
    }
    return {
      mediaMsgs: media.reverse(),
      fileMsgs: files.reverse(),
      voiceMsgs: voice.reverse(),
    };
  }, [messages]);

  const copyUsername = () => {
    void navigator.clipboard.writeText(`@${peer.username}`).then(() => {
      setCopiedUser(true);
      pushToast(`Copied @${peer.username}`, 'success');
      window.setTimeout(() => setCopiedUser(false), 1800);
    });
  };

  const verified = isVerifiedAccount(peer);

  return (
    <div className="flex flex-col h-full w-full bg-[var(--tg-sidebar)] text-[var(--tg-text)]">
      {/* Header Bar */}
      <div
        className={`h-[56px] px-3 sm:px-4 flex items-center justify-between border-b border-black/10 sm:border-[var(--tg-border)] shrink-0 ${
          !isDesktopDocked
            ? 'bg-[#517DA2] text-white sm:bg-[var(--tg-sidebar)] sm:text-[var(--tg-text)] dark:bg-[#17212B] dark:text-[#F5F5F5] pt-safe'
            : ''
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 -ml-1 rounded-full hover:bg-black/10 dark:hover:bg-[var(--tg-surface)] active:bg-white/15 transition cursor-pointer shrink-0"
            aria-label="Close info"
          >
            {isDesktopDocked ? <X className="w-5 h-5" /> : <ArrowLeft className="w-5 h-5" />}
          </button>
          <h2 className="text-[17px] sm:text-[16px] font-semibold truncate">
            {conversation.isBot ? 'Bot Info' : 'User Info'}
          </h2>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!conversation.isBot && (
            <button
              type="button"
              onClick={() => {
                if (!isDesktopDocked) onClose();
                onOpenSafety();
              }}
              title="Verify E2EE Safety Number"
              className={`p-2 rounded-full transition cursor-pointer ${
                !isDesktopDocked
                  ? 'hover:bg-white/15 text-emerald-200 sm:text-emerald-500 dark:text-emerald-400'
                  : 'hover:bg-[var(--tg-surface)] text-emerald-500 dark:text-emerald-400'
              }`}
            >
              <ShieldCheck className="w-5 h-5 sm:w-4 sm:h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 min-h-0 overflow-y-auto tg-scroll px-4 py-4 pb-safe space-y-4">
        {/* Hero Avatar + Name + Status */}
        <div className="flex flex-col items-center text-center pt-1">
          <button
            type="button"
            onClick={() => {
              if (peer.avatarUrl) {
                onOpenLightbox(peer.avatarUrl, peer.displayName);
              }
            }}
            className={`rounded-full ${
              peer.avatarUrl ? 'cursor-zoom-in hover:opacity-95' : 'cursor-default'
            } transition`}
            title={peer.avatarUrl ? 'View full photo' : undefined}
          >
            <Avatar
              username={peer.username}
              displayName={peer.displayName}
              avatarUrl={peer.avatarUrl}
              size="xl"
              online={conversation.isBot ? false : isOnline}
            />
          </button>

          <div className="mt-3 flex items-center justify-center gap-1.5 max-w-full px-3">
            <h3 className="text-[20px] sm:text-[19px] font-bold tracking-tight truncate">
              {peer.displayName}
            </h3>
            <VerifiedBadge user={peer} size="md" />
          </div>

          <div className="text-xs mt-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 px-2">
            {conversation.isBot ? (
              <span className="text-[var(--tg-accent)] font-medium">
                official bot • service announcements
              </span>
            ) : isOnline ? (
              <span className="text-[var(--tg-accent)] font-medium">online</span>
            ) : (
              <span className="text-[var(--tg-muted)]">{formatLastSeen(peer.lastSeenAt)}</span>
            )}
            {verified && !conversation.isBot && (
              isOfficialAccount(peer) ? (
                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-500 dark:text-amber-400 border border-amber-500/25 text-[10px] font-semibold">
                  Verified Admin
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full bg-[#4EA4F6]/15 text-[#4EA4F6] border border-[#4EA4F6]/25 text-[10px] font-semibold">
                  Verified
                </span>
              )
            )}
          </div>
        </div>

        {/* Telegram Quick Action Tiles */}
        <div
          className={`grid gap-2 ${
            isDesktopDocked
              ? conversation.isBot
                ? 'grid-cols-2'
                : 'grid-cols-3'
              : conversation.isBot
              ? 'grid-cols-3'
              : 'grid-cols-4'
          }`}
        >
          {!isDesktopDocked && onMessage && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onMessage();
              }}
              className="min-w-0 flex flex-col items-center justify-center gap-1.5 py-2.5 px-1 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] active:scale-95 transition cursor-pointer"
            >
              <MessageCircle className="w-[18px] h-[18px] text-[var(--tg-accent)] shrink-0" />
              <span className="text-[11px] font-medium truncate max-w-full">Message</span>
            </button>
          )}

          {!conversation.isBot && (
            <button
              type="button"
              onClick={() => {
                if (!isDesktopDocked) onClose();
                onStartCall(conversation.id, peer);
              }}
              className="min-w-0 flex flex-col items-center justify-center gap-1.5 py-2.5 px-1 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] active:scale-95 transition cursor-pointer"
            >
              <Phone className="w-[18px] h-[18px] text-emerald-500 dark:text-emerald-400 shrink-0" />
              <span className="text-[11px] font-medium truncate max-w-full">Call</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              toggleMuteConversation(conversation.id);
              pushToast(
                isMuted ? `Unmuted @${peer.username}` : `Muted @${peer.username}`,
                'info'
              );
            }}
            className="min-w-0 flex flex-col items-center justify-center gap-1.5 py-2.5 px-1 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] active:scale-95 transition cursor-pointer"
          >
            {isMuted ? (
              <Bell className="w-[18px] h-[18px] text-amber-500 dark:text-amber-400 shrink-0" />
            ) : (
              <BellOff className="w-[18px] h-[18px] text-[var(--tg-accent)] shrink-0" />
            )}
            <span className="text-[11px] font-medium truncate max-w-full">
              {isMuted ? 'Unmute' : 'Mute'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (!isDesktopDocked) onClose();
              onOpenSearch();
            }}
            className="min-w-0 flex flex-col items-center justify-center gap-1.5 py-2.5 px-1 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] active:scale-95 transition cursor-pointer"
          >
            <Search className="w-[18px] h-[18px] text-[var(--tg-accent)] shrink-0" />
            <span className="text-[11px] font-medium truncate max-w-full">Search</span>
          </button>
        </div>

        {/* Telegram Info Cells */}
        <div className="rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] divide-y divide-[var(--tg-border)] overflow-hidden">
          <button
            type="button"
            onClick={copyUsername}
            className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--tg-surface-hover)] transition cursor-pointer"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-[var(--tg-accent)] truncate">
                @{peer.username}
              </div>
              <div className="text-[11px] text-[var(--tg-muted)]">Username • Tap to copy</div>
            </div>
            {copiedUser ? (
              <Check className="w-4 h-4 text-emerald-500 shrink-0" />
            ) : (
              <Copy className="w-4 h-4 text-[var(--tg-muted)] shrink-0" />
            )}
          </button>

          <div className="px-3.5 py-3">
            <div className="text-[13.5px] leading-relaxed break-words">
              {peer.bio
                ? renderSafeText(peer.bio, {
                    onMentionClick: onMentionClick
                      ? (u) => {
                          if (!isDesktopDocked) onClose();
                          onMentionClick(u);
                        }
                      : undefined,
                  })
                : conversation.isBot
                ? 'Official OutPostChat verified announcement & security relay.'
                : 'Zero-knowledge encrypted operator'}
            </div>
            <div className="text-[11px] text-[var(--tg-muted)] mt-0.5">Bio</div>
          </div>

          {!conversation.isBot && (
            <>
              <div className="px-3.5 py-3">
                <button
                  type="button"
                  onClick={() => setTimerPickerOpen((v) => !v)}
                  className="w-full flex items-center justify-between gap-3 text-left cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-medium flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 shrink-0" />
                      <span className="truncate">Auto-Delete Messages</span>
                    </div>
                    <div className="text-[11px] text-[var(--tg-muted)] truncate">
                      {formatTimerLabel(conversation.disappearingSeconds)}
                    </div>
                  </div>
                  <span className="text-[11.5px] font-semibold text-[var(--tg-accent)] shrink-0">
                    {timerPickerOpen ? 'Hide' : 'Change'}
                  </span>
                </button>

                {timerPickerOpen && (
                  <div className="grid grid-cols-3 gap-1.5 mt-2.5 pt-2.5 border-t border-[var(--tg-border)]">
                    {[
                      { sec: 0, label: '36h Default' },
                      { sec: 30, label: '30s' },
                      { sec: 300, label: '5m' },
                      { sec: 3600, label: '1h' },
                      { sec: 43200, label: '12h' },
                      { sec: 86400, label: '24h' },
                    ].map((opt) => (
                      <button
                        key={opt.sec}
                        type="button"
                        onClick={() => {
                          onSetDisappearingTimer(opt.sec);
                          setTimerPickerOpen(false);
                        }}
                        className={`px-2 py-2 rounded-xl text-[11px] font-semibold transition cursor-pointer ${
                          conversation.disappearingSeconds === opt.sec
                            ? 'bg-[var(--tg-accent)] text-white'
                            : 'bg-[var(--tg-sidebar)] hover:bg-[var(--tg-surface-hover)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  if (!isDesktopDocked) onClose();
                  onOpenSafety();
                }}
                className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left hover:bg-[var(--tg-surface-hover)] transition cursor-pointer"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[13.5px] font-medium flex items-center gap-1.5">
                    <Lock
                      className={`w-3.5 h-3.5 shrink-0 ${
                        isKeyChanged
                          ? 'text-rose-500'
                          : isKeyVerified
                          ? 'text-emerald-500'
                          : 'text-amber-500'
                      }`}
                    />
                    <span className="truncate">Encryption &amp; Safety Number</span>
                  </div>
                  <div
                    className={`text-[11px] truncate ${
                      isKeyChanged
                        ? 'text-rose-500 dark:text-rose-400'
                        : isKeyVerified
                        ? 'text-emerald-600 dark:text-emerald-400/90'
                        : 'text-amber-600 dark:text-amber-300/90'
                    }`}
                  >
                    {isKeyChanged
                      ? 'Keys changed — tap to verify'
                      : isKeyVerified
                      ? 'Double Ratchet • Verified out-of-band'
                      : 'Double Ratchet • Tap to verify key'}
                  </div>
                </div>
                <ShieldCheck
                  className={`w-4 h-4 shrink-0 ${
                    isKeyChanged
                      ? 'text-rose-500'
                      : isKeyVerified
                      ? 'text-emerald-500'
                      : 'text-amber-500'
                  }`}
                />
              </button>

              {!conversation.isGroup && (
                <button
                  type="button"
                  disabled={blockBusy}
                  onClick={() => void handleToggleBlock()}
                  className="w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left hover:bg-rose-500/10 transition cursor-pointer disabled:opacity-50"
                >
                  <div className="min-w-0 flex-1">
                    <div
                      className={`text-[13.5px] font-medium flex items-center gap-1.5 ${
                        conversation.isBlockedByMe
                          ? 'text-emerald-500'
                          : 'text-rose-500 dark:text-rose-400'
                      }`}
                    >
                      <Ban className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">
                        {conversation.isBlockedByMe
                          ? `Unblock @${peer.username}`
                          : `Block @${peer.username}`}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--tg-muted)] truncate">
                      {conversation.isBlockedByMe
                        ? 'Allow messages & calls again'
                        : 'Stop incoming DMs & voice calls'}
                    </div>
                  </div>
                </button>
              )}
            </>
          )}
        </div>

        {/* Telegram Shared Media / Files / Voice Tabs */}
        {!conversation.isBot && (
          <div className="rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] overflow-hidden">
            <div className="flex border-b border-[var(--tg-border)]">
              {([
                { id: 'media', label: `Media (${mediaMsgs.length})` },
                { id: 'files', label: `Files (${fileMsgs.length})` },
                { id: 'voice', label: `Voice (${voiceMsgs.length})` },
              ] as const).map((tab) => {
                const active = sharedTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setSharedTab(tab.id)}
                    className={`relative flex-1 py-2.5 text-xs font-semibold transition cursor-pointer text-center ${
                      active
                        ? 'text-[var(--tg-accent)]'
                        : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
                    }`}
                  >
                    {tab.label}
                    {active && (
                      <span className="absolute bottom-0 left-3 right-3 h-0.5 rounded-t-full bg-[var(--tg-accent)]" />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="p-3">
              {sharedTab === 'media' &&
                (mediaMsgs.length === 0 ? (
                  <div className="text-center py-5 text-[11.5px] text-[var(--tg-muted)]">
                    No shared photos, GIFs, or stickers yet
                  </div>
                ) : (
                  <div className="grid grid-cols-3 gap-1.5 max-h-48 overflow-y-auto tg-scroll">
                    {mediaMsgs.slice(0, 18).map((m) => {
                      const preview = m.decrypted?.gifUrl || m.decrypted?.stickerUrl;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            if (!isDesktopDocked) onClose();
                            onJumpToMessage(m.id);
                          }}
                          className="aspect-square rounded-xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] overflow-hidden flex flex-col items-center justify-center p-1.5 hover:border-[var(--tg-accent)] transition cursor-pointer"
                        >
                          {preview ? (
                            <img
                              src={preview}
                              alt={m.decrypted?.gifTitle ?? 'Media'}
                              className="w-full h-full object-contain rounded-lg"
                            />
                          ) : (
                            <>
                              <Film className="w-5 h-5 text-[var(--tg-accent)] mb-1" />
                              <span className="text-[10px] text-[var(--tg-muted)] truncate w-full text-center">
                                {m.decrypted?.media?.fileName ?? m.decrypted?.kind}
                              </span>
                            </>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))}

              {sharedTab === 'files' &&
                (fileMsgs.length === 0 ? (
                  <div className="text-center py-5 text-[11.5px] text-[var(--tg-muted)]">
                    No encrypted files shared yet
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto tg-scroll">
                    {fileMsgs.slice(0, 15).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          if (!isDesktopDocked) onClose();
                          onJumpToMessage(m.id);
                        }}
                        className="w-full flex items-center gap-2.5 p-2 rounded-xl bg-[var(--tg-sidebar)] hover:bg-[var(--tg-surface-hover)] text-left transition cursor-pointer"
                      >
                        <FileText className="w-4 h-4 text-[var(--tg-accent)] shrink-0" />
                        <span className="text-xs truncate flex-1">
                          {m.decrypted?.media?.fileName ?? 'Encrypted File'}
                        </span>
                      </button>
                    ))}
                  </div>
                ))}

              {sharedTab === 'voice' &&
                (voiceMsgs.length === 0 ? (
                  <div className="text-center py-5 text-[11.5px] text-[var(--tg-muted)]">
                    No encrypted voice notes shared yet
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto tg-scroll">
                    {voiceMsgs.slice(0, 15).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          if (!isDesktopDocked) onClose();
                          onJumpToMessage(m.id);
                        }}
                        className="w-full flex items-center justify-between gap-2.5 p-2 rounded-xl bg-[var(--tg-sidebar)] hover:bg-[var(--tg-surface-hover)] text-left transition cursor-pointer"
                      >
                        <span className="flex items-center gap-2 text-xs min-w-0">
                          <Mic className="w-4 h-4 text-[var(--tg-accent)] shrink-0" />
                          <span className="truncate">Voice message</span>
                        </span>
                        <span className="text-[11px] text-[var(--tg-muted)] tabular-nums shrink-0">
                          {m.decrypted?.media?.durationSec
                            ? `${m.decrypted.media.durationSec}s`
                            : 'Audio'}
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const PeerProfileModal: React.FC<PeerInfoProps> = (props) => {
  return (
    <div
      onClick={props.onClose}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-stretch sm:items-center justify-center sm:p-4"
    >
      <motion.div
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, x: 40 }}
        animate={{ opacity: 1, x: 0 }}
        exit={{ opacity: 0, x: 40 }}
        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
        className="w-full h-full sm:h-auto sm:max-w-md sm:max-h-[88dvh] rounded-none sm:rounded-[24px] bg-[var(--tg-sidebar)] sm:border sm:border-[var(--tg-border)] shadow-[0_24px_70px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
      >
        <PeerInfoBody {...props} />
      </motion.div>
    </div>
  );
};
