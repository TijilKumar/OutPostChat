import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Edit3,
  Lock,
  LogOut,
  Menu,
  Moon,
  Phone,
  Pin,
  Search,
  Shield,
  ShieldAlert,
  Sun,
  User,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  isPushSupported,
  registerServiceWorkerAndPush,
  unsubscribePush,
} from '../lib/pushClient';
import { useAppStore } from '../store/useAppStore';
import type { ConversationSummary, PublicUser } from '../types';
import { Avatar } from './Avatar';
import { isVerifiedAccount, VerifiedBadge } from './VerifiedBadge';

interface SidebarProps {
  onOpenProfile: () => void;
  onOpenPrivacy: () => void;
  onSelectConversation: (convId: string) => void;
  onStartDirectCall: (convId: string, peer: PublicUser) => void;
}

function previewText(conv: ConversationSummary): string {
  const lm = conv.lastMessage;
  if (!lm) return 'Encrypted chat ready';
  if (lm.decryptionError) return 'Verification failed';
  const p = lm.decrypted;
  if (!p) return 'Encrypted message';
  if (p.kind === 'sticker') return 'Sticker';
  if (p.kind === 'gif') return 'GIF';
  if (p.kind === 'image') return p.text ? `Photo: ${p.text}` : 'Photo';
  if (p.kind === 'video') return p.text ? `Video: ${p.text}` : 'Video';
  if (p.kind === 'voice') return 'Voice message';
  if (p.kind === 'file') return p.media?.fileName ?? 'Document';
  return p.text ?? '';
}

function formatListTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

export const Sidebar: React.FC<SidebarProps> = ({
  onOpenProfile,
  onOpenPrivacy,
  onSelectConversation,
  onStartDirectCall,
}) => {
  const user = useAppStore((s) => s.user);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const typingByConv = useAppStore((s) => s.typingByConv);
  const recordingByConv = useAppStore((s) => s.recordingByConv);
  const onlineUserIds = useAppStore((s) => s.onlineUserIds);
  const pinnedConvIds = useAppStore((s) => s.pinnedConvIds);
  const mutedConvIds = useAppStore((s) => s.mutedConvIds);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const privacy = useAppStore((s) => s.privacy);
  const updatePrivacy = useAppStore((s) => s.updatePrivacy);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const resetSessionState = useAppStore((s) => s.resetSessionState);
  const pushToast = useAppStore((s) => s.pushToast);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PublicUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [folderTab, setFolderTab] = useState<'all' | 'unread' | 'pinned'>('all');
  const [pushDismissed, setPushDismissed] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 40);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@/, '');
    if (!q) {
      setSearchResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiFetch<{ users: PublicUser[] }>(
          `/api/users/search?q=${encodeURIComponent(q)}`
        );
        setSearchResults(res.users);
      } catch {
        setSearchResults([]);
      } finally {
        setSearching(false);
      }
    }, 200);

    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const startChatWith = async (peer: PublicUser, alsoCall = false) => {
    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ peerUsername: peer.username }),
      });
      upsertConversation(res.conversation);
      setSearchQuery('');
      setSearchResults([]);
      setSearchOpen(false);
      setActiveView('chat');
      onSelectConversation(res.conversation.id);
      if (alsoCall) {
        onStartDirectCall(res.conversation.id, res.conversation.peer);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not open chat', 'danger');
    }
  };

  const handleLogout = async () => {
    await unsubscribePush().catch(() => {});
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    resetSessionState();
    pushToast('Keys cleared & signed out', 'info');
  };

  const handleEnablePush = async () => {
    const res = await registerServiceWorkerAndPush(true);
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      updatePrivacy({ notificationsEnabled: true });
      setPushDismissed(true);
      pushToast(
        res.reason
          ? `Notifications active (${res.reason})`
          : 'Background notifications enabled for messages & calls!',
        'success'
      );
    } else {
      pushToast(res.reason ?? 'Permission needed for notifications', 'warning');
    }
  };

  const openSearchMode = () => {
    setSearchOpen(true);
    setTimeout(() => searchInputRef.current?.focus(), 50);
  };

  const showPushPrompt =
    !pushDismissed &&
    !privacy.notificationsEnabled &&
    isPushSupported() &&
    typeof Notification !== 'undefined' &&
    Notification.permission !== 'denied';

  const sortedConversations = [...conversations]
    .filter((c) => {
      if (folderTab === 'unread') return c.unreadCount > 0;
      if (folderTab === 'pinned') return Boolean(pinnedConvIds[c.id] || c.isPinned);
      return true;
    })
    .sort((a, b) => {
      const ap = pinnedConvIds[a.id] || a.isPinned ? 1 : 0;
      const bp = pinnedConvIds[b.id] || b.isPinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.lastMessageAt.localeCompare(a.lastMessageAt);
    });

  const totalUnread = conversations.reduce((acc, c) => acc + (c.unreadCount > 0 ? 1 : 0), 0);
  const isBlaze = user?.username === 'blaze' && user?.role === 'SUPER_ADMIN';

  return (
    <aside className="relative h-full w-full flex flex-col bg-[var(--tg-sidebar)] border-r border-[var(--tg-border)] select-none transition-colors duration-200">
      {/* Authentic Telegram Top App Bar */}
      <div className="h-14 px-2.5 sm:px-3 flex items-center justify-between gap-2 bg-[#517DA2] text-white dark:bg-[#17212B] dark:text-[#F5F5F5] shrink-0">
        {searchOpen ? (
          <div className="flex-1 flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery('');
              }}
              className="p-2 rounded-full hover:bg-white/10 cursor-pointer"
              aria-label="Close search"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search @username..."
              className="flex-1 bg-transparent text-[16px] sm:text-sm py-1.5 placeholder:text-white/70 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="p-1.5 opacity-80 hover:opacity-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                aria-label="Open menu"
                className="p-2 rounded-full hover:bg-white/10 transition cursor-pointer shrink-0"
              >
                <Menu className="w-5 h-5" />
              </button>
              <div className="text-[19px] font-semibold tracking-tight leading-tight truncate">
                OutPostChat
              </div>
            </div>

            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                aria-label="Toggle theme"
                title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Night Mode'}
                className="p-2 rounded-full hover:bg-white/12 transition cursor-pointer"
              >
                {theme === 'dark' ? <Sun className="w-[18px] h-[18px]" /> : <Moon className="w-[18px] h-[18px]" />}
              </button>
              <button
                type="button"
                onClick={openSearchMode}
                aria-label="Search users"
                title="Search @username (Ctrl+K)"
                className="p-2 rounded-full hover:bg-white/12 transition cursor-pointer"
              >
                <Search className="w-5 h-5" />
              </button>
            </div>
          </>
        )}
      </div>

      {/* Telegram Folder Tabs Strip with Animated Underline */}
      {!searchOpen && (
        <div className="px-3 flex items-center justify-between border-b border-[var(--tg-border)] shrink-0">
          <div className="flex items-center gap-4">
            {([
              { id: 'all', label: 'All' },
              { id: 'unread', label: 'Unread' },
              { id: 'pinned', label: 'Pinned' },
            ] as const).map((tab) => {
              const active = folderTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFolderTab(tab.id)}
                  className={`relative py-2.5 text-[13px] font-semibold transition cursor-pointer flex items-center gap-1.5 ${
                    active ? 'text-[var(--tg-accent)]' : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.id === 'unread' && totalUnread > 0 && (
                    <span className="px-1.5 min-w-[18px] h-[18px] rounded-full bg-[var(--tg-accent)] text-white text-[10px] font-bold flex items-center justify-center">
                      {totalUnread}
                    </span>
                  )}
                  {active && (
                    <motion.div
                      layoutId="tgFolderUnderline"
                      className="absolute bottom-0 left-0 right-0 h-[3px] rounded-t-full bg-[var(--tg-accent)]"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {showPushPrompt && !searchOpen && (
        <div className="mx-3 mt-2.5 px-3 py-2 rounded-2xl bg-sky-500/10 border border-sky-500/25 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bell className="w-4 h-4 text-sky-400 shrink-0" />
            <span className="text-[11px] text-sky-200 leading-tight">
              Enable call & message alerts when closed
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleEnablePush}
              className="px-2.5 py-1 rounded-lg bg-[var(--tg-accent)] text-white text-[10px] font-semibold cursor-pointer"
            >
              Enable
            </button>
            <button
              type="button"
              onClick={() => setPushDismissed(true)}
              className="p-1 text-[var(--tg-muted)] hover:text-white cursor-pointer"
              aria-label="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Search Directory Results */}
      {searchOpen ? (
        <div className="flex-1 overflow-y-auto tg-scroll pb-20">
          <div className="px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--tg-muted)]">
            {searchQuery.trim()
              ? searching
                ? 'Searching encrypted directory...'
                : 'Global Users'
              : 'Type any @username to message or call'}
          </div>
          {searchQuery.trim() && searchResults.length === 0 && !searching ? (
            <div className="text-xs text-[var(--tg-muted)] text-center py-12">
              No matching @username found
            </div>
          ) : (
            searchResults.map((u) => (
              <div
                key={u.id}
                onClick={() => startChatWith(u, false)}
                className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-[var(--tg-surface-hover)] transition cursor-pointer"
              >
                <Avatar
                  username={u.username}
                  displayName={u.displayName}
                  avatarUrl={u.avatarUrl}
                  size="md"
                  online={Boolean(onlineUserIds[u.id])}
                />
                <div className="flex-1 min-w-0">
                  <div className="text-[15px] font-semibold truncate flex items-center gap-1">
                    <span className="truncate">{u.displayName}</span>
                    <VerifiedBadge user={u} />
                  </div>
                  <div className="text-xs text-[var(--tg-accent)] truncate">@{u.username}</div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void startChatWith(u, true);
                  }}
                  title={`Call @${u.username}`}
                  className="p-2.5 rounded-full bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-400 transition cursor-pointer"
                >
                  <Phone className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>
      ) : (
        /* Authentic Telegram Chat List Rows */
        <div className="flex-1 overflow-y-auto tg-scroll pb-20">
          {sortedConversations.length === 0 ? (
            <div className="flex flex-col items-center justify-center text-center px-6 py-20">
              <img
                src="/logo.png"
                alt="OutPostChat"
                className="w-16 h-16 rounded-2xl opacity-90 mb-4 shadow-lg"
              />
              <p className="text-base font-semibold">No chats here yet</p>
              <p className="text-xs text-[var(--tg-muted)] mt-1 max-w-[230px] leading-relaxed">
                Tap the pencil button below to search any{' '}
                <span className="text-[var(--tg-accent)] font-medium">@username</span> and start an encrypted chat or voice call.
              </p>
            </div>
          ) : (
            sortedConversations.map((conv) => {
              const isSelected = conv.id === activeConversationId;
              const isOnline = Boolean(onlineUserIds[conv.peer.id]);
              const isTyping = Boolean(typingByConv[conv.id]);
              const isRecording = Boolean(recordingByConv[conv.id]);
              const isPinned = Boolean(pinnedConvIds[conv.id]);
              const isMuted = Boolean(mutedConvIds[conv.id]);
              const lm = conv.lastMessage;
              const isOwnLast = lm?.senderId === user?.id;

              return (
                <div
                  key={conv.id}
                  onClick={() => {
                    setActiveView('chat');
                    onSelectConversation(conv.id);
                  }}
                  className={`group relative flex items-center gap-3 px-3 py-2.5 md:mx-2 md:my-0.5 md:rounded-2xl cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[var(--tg-accent)] text-white md:shadow-[0_4px_14px_rgba(51,144,236,0.28)]'
                      : 'hover:bg-[var(--tg-surface-hover)] active:bg-[var(--tg-surface)]'
                  }`}
                >
                  <Avatar
                    username={conv.peer.username}
                    displayName={conv.peer.displayName}
                    avatarUrl={conv.peer.avatarUrl}
                    size="md"
                    online={conv.isBot ? undefined : isOnline}
                  />

                  <div className="flex-1 min-w-0 py-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold truncate flex items-center gap-1">
                        <span className="truncate">{conv.peer.displayName}</span>
                        {isVerifiedAccount(conv.peer) ? (
                          <VerifiedBadge user={conv.peer} inverted={isSelected} />
                        ) : (
                          <Lock
                            className={`w-3 h-3 shrink-0 ${
                              isSelected ? 'text-white/80' : 'text-emerald-400/90'
                            }`}
                          />
                        )}
                        {isMuted && (
                          <BellOff
                            className={`w-3 h-3 shrink-0 ${
                              isSelected ? 'text-white/75' : 'text-[var(--tg-muted)]'
                            }`}
                          />
                        )}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        {isOwnLast && lm && (
                          <span className={isSelected ? 'text-white/90' : 'text-[var(--tg-accent)]'}>
                            {lm.status === 'read' ? (
                              <CheckCheck className="w-3.5 h-3.5" />
                            ) : (
                              <Check className="w-3.5 h-3.5" />
                            )}
                          </span>
                        )}
                        <span
                          className={`text-[11px] tabular-nums ${
                            isSelected ? 'text-white/85' : 'text-[var(--tg-muted)]'
                          }`}
                        >
                          {formatListTime(conv.lastMessageAt)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <span
                        className={`text-[13px] truncate ${
                          isRecording || isTyping
                            ? isSelected
                              ? 'text-white font-medium'
                              : 'text-[var(--tg-accent)] font-medium'
                            : isSelected
                            ? 'text-white/90'
                            : 'text-[var(--tg-muted)]'
                        }`}
                      >
                        {isRecording
                          ? 'recording voice message...'
                          : isTyping
                          ? 'typing...'
                          : previewText(conv)}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePinConversation(conv.id);
                          }}
                          title={isPinned ? 'Unpin chat' : 'Pin chat'}
                          className={`p-0.5 rounded opacity-0 group-hover:opacity-100 transition cursor-pointer ${
                            isPinned ? 'opacity-100' : ''
                          }`}
                        >
                          <Pin className={`w-3 h-3 ${isPinned ? 'fill-current' : ''}`} />
                        </button>
                        {conv.unreadCount > 0 && (
                          <span
                            className={`px-1.5 min-w-[20px] h-5 rounded-full text-[11px] font-bold flex items-center justify-center ${
                              isSelected
                                ? 'bg-white text-[var(--tg-accent)]'
                                : 'bg-[var(--tg-accent)] text-white'
                            }`}
                          >
                            {conv.unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  {/* Authentic Telegram Indented Hairline Divider */}
                  {!isSelected && (
                    <span className="md:hidden pointer-events-none absolute bottom-0 right-0 left-[68px] h-px bg-[var(--tg-border)]" />
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Telegram Floating Action Button (New Encrypted Chat) */}
      {!searchOpen && (
        <button
          type="button"
          onClick={openSearchMode}
          aria-label="New encrypted message"
          title="New encrypted chat or call"
          className="absolute bottom-5 right-5 z-20 w-14 h-14 rounded-full bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] active:scale-95 text-white shadow-[0_6px_22px_rgba(51,144,236,0.45)] flex items-center justify-center transition cursor-pointer"
        >
          <Edit3 className="w-6 h-6" />
        </button>
      )}

      {/* Slide-out Telegram Hamburger Drawer */}
      <AnimatePresence>
        {drawerOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setDrawerOpen(false)}
              className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px]"
            />
            <motion.div
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 28, stiffness: 300 }}
              className="fixed top-0 left-0 bottom-0 z-50 w-72 bg-[var(--tg-sidebar)] border-r border-[var(--tg-border)] shadow-2xl flex flex-col"
            >
              <div className="p-5 bg-gradient-to-br from-[#1C2C3E] to-[#111A24] text-white">
                <div className="flex items-center justify-between mb-4">
                  <Avatar
                    username={user?.username ?? 'op'}
                    displayName={user?.displayName ?? 'Operator'}
                    avatarUrl={user?.avatarUrl}
                    size="lg"
                  />
                  <button
                    type="button"
                    onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                    className="p-2 rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
                    title="Toggle Theme"
                  >
                    {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                  </button>
                </div>
                <div className="font-bold text-base truncate flex items-center gap-1.5">
                  <span className="truncate">{user?.displayName}</span>
                  <VerifiedBadge user={user} inverted />
                </div>
                <div className="text-xs text-sky-300 flex items-center gap-1 mt-0.5">
                  <Lock className="w-3 h-3" />@{user?.username}
                </div>
              </div>

              <div className="flex-1 p-2.5 space-y-1 overflow-y-auto">
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    onOpenProfile();
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-8 h-8 rounded-full bg-sky-500/15 text-sky-400 flex items-center justify-center shrink-0">
                    <User className="w-4 h-4" />
                  </span>
                  My Profile
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    onOpenPrivacy();
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-8 h-8 rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
                    <Shield className="w-4 h-4" />
                  </span>
                  Privacy, Shield & Wallpaper
                </button>

                <button
                  type="button"
                  onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                  className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-sm font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="flex items-center gap-3">
                    <span className="w-8 h-8 rounded-full bg-indigo-500/15 text-indigo-400 flex items-center justify-center shrink-0">
                      {theme === 'dark' ? (
                        <Moon className="w-4 h-4" />
                      ) : (
                        <Sun className="w-4 h-4" />
                      )}
                    </span>
                    {theme === 'dark' ? 'Night Mode' : 'Light Mode'}
                  </span>
                  <span className="text-[11px] font-semibold px-2.5 py-0.5 rounded-full bg-[var(--tg-accent)]/15 text-[var(--tg-accent)]">
                    {theme === 'dark' ? 'ON' : 'OFF'}
                  </span>
                </button>

                {isBlaze && (
                  <button
                    type="button"
                    onClick={() => {
                      setDrawerOpen(false);
                      setActiveView('admin');
                      window.history.pushState({}, '', '/admin');
                    }}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm bg-amber-500/10 hover:bg-amber-500/20 text-amber-400 font-semibold transition cursor-pointer"
                  >
                    <span className="w-8 h-8 rounded-full bg-amber-500/20 text-amber-400 flex items-center justify-center shrink-0">
                      <ShieldAlert className="w-4 h-4" />
                    </span>
                    Blaze Command Center
                  </button>
                )}
              </div>

              <div className="p-3 border-t border-[var(--tg-border)]">
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
                >
                  <LogOut className="w-4 h-4" />
                  Lock Keys & Sign Out
                </button>
                <div className="flex items-center justify-between px-3 pt-3 text-[11px] text-[var(--tg-muted)]">
                  <span className="flex items-center gap-2">
                    <img src="/logo.png" alt="" className="w-4 h-4 rounded" />
                    OutPostChat
                  </span>
                  <span className="text-amber-400">36h Ephemeral</span>
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </aside>
  );
};
