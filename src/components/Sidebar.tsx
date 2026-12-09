import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Edit3,
  FileText,
  Image as ImageIcon,
  Lock,
  LogOut,
  Menu,
  MessageCircle,
  MessageSquarePlus,
  Mic,
  Moon,
  MoreVertical,
  Phone,
  Pin,
  PinOff,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Sun,
  User,
  Users,
  Video,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { triggerHaptic } from '../lib/haptics';
import { isPushSupported, registerServiceWorkerAndPush, unsubscribePush } from '../lib/pushClient';
import { formatPreviewText } from '../lib/preview';
import { useAppStore } from '../store/useAppStore';
import type { ConversationSummary, PublicUser } from '../types';
import { AppDownloadLinks } from './AppDownloadLinks';
import { Avatar } from './Avatar';
import { CreateGroupModal, JoinGroupModal } from './GroupModal';
import { isVerifiedAccount, VerifiedBadge } from './VerifiedBadge';

interface SidebarProps {
  onOpenProfile: () => void;
  onOpenPrivacy: () => void;
  onSelectConversation: (convId: string) => void;
  onStartDirectCall: (convId: string, peer: PublicUser) => void;
  onRefreshConversations?: () => void;
}

function previewMeta(conv: ConversationSummary): {
  tag?: string;
  text: string;
  icon?: 'photo' | 'video' | 'voice' | 'file' | 'sticker';
} {
  const lm = conv.lastMessage;
  if (!lm) return { text: 'Encrypted chat ready' };
  if (lm.decryptionError) return { text: 'Verification failed' };
  const p = lm.decrypted;
  if (!p) return { text: 'Encrypted message' };
  if (p.kind === 'sticker') return { tag: 'Sticker', text: '', icon: 'sticker' };
  if (p.kind === 'gif') return { tag: 'GIF', text: formatPreviewText(p.gifTitle ?? ''), icon: 'sticker' };
  if (p.kind === 'image') return { tag: 'Photo', text: formatPreviewText(p.text ?? ''), icon: 'photo' };
  if (p.kind === 'video') return { tag: 'Video', text: formatPreviewText(p.text ?? ''), icon: 'video' };
  if (p.kind === 'voice') return { tag: 'Voice message', text: '', icon: 'voice' };
  if (p.kind === 'file') return { tag: p.media?.fileName ?? 'Document', text: '', icon: 'file' };
  if (p.kind === 'poll') return { tag: 'Poll', text: formatPreviewText(p.poll?.question ?? '') };
  return { text: formatPreviewText(p.text ?? '') };
}

function formatListTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    const diffDays = Math.floor((now.getTime() - d.getTime()) / 86_400_000);
    if (diffDays < 7) {
      return d.toLocaleDateString([], { weekday: 'short' });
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
  onRefreshConversations,
}) => {
  const user = useAppStore((s) => s.user);
  const conversations = useAppStore((s) => s.conversations);
  const conversationsLoading = useAppStore((s) => s.conversationsLoading);
  const conversationsLoaded = useAppStore((s) => s.conversationsLoaded);
  const conversationsError = useAppStore((s) => s.conversationsError);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const typingByConv = useAppStore((s) => s.typingByConv);
  const recordingByConv = useAppStore((s) => s.recordingByConv);
  const onlineUserIds = useAppStore((s) => s.onlineUserIds);
  const pinnedConvIds = useAppStore((s) => s.pinnedConvIds);
  const mutedConvIds = useAppStore((s) => s.mutedConvIds);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const toggleMuteConversation = useAppStore((s) => s.toggleMuteConversation);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const privacy = useAppStore((s) => s.privacy);
  const updatePrivacy = useAppStore((s) => s.updatePrivacy);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const resetSessionState = useAppStore((s) => s.resetSessionState);
  const pushToast = useAppStore((s) => s.pushToast);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [desktopSearchFocused, setDesktopSearchFocused] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PublicUser[]>([]);
  const [groupSearchResults, setGroupSearchResults] = useState<
    Array<{
      id: string;
      username: string;
      name: string;
      bio?: string | null;
      avatarUrl?: string | null;
      isVerified?: boolean;
      isMember: boolean;
    }>
  >([]);
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [joinLinkTarget, setJoinLinkTarget] = useState<{ token: string; rawKey: string | null } | null>(null);
  const [searching, setSearching] = useState(false);
  const [folderTab, setFolderTab] = useState<'all' | 'unread' | 'groups' | 'pinned'>('all');
  const [pushDismissed, setPushDismissed] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    conv: ConversationSummary;
    x: number;
    y: number;
  } | null>(null);
  const [mobileSheetConv, setMobileSheetConv] = useState<ConversationSummary | null>(null);

  const desktopSearchRef = useRef<HTMLInputElement | null>(null);
  const mobileSearchRef = useRef<HTMLInputElement | null>(null);
  const longPressTimerRef = useRef<number | null>(null);

  const isSearching = mobileSearchOpen || searchQuery.trim().length > 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (window.innerWidth >= 768) {
          desktopSearchRef.current?.focus();
        } else {
          setMobileSearchOpen(true);
          setTimeout(() => mobileSearchRef.current?.focus(), 40);
        }
      } else if (e.key === 'Escape') {
        setContextMenu(null);
        if (searchQuery) setSearchQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchQuery]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@/, '');
    if (!q) {
      setSearchResults([]);
      setGroupSearchResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await apiFetch<{
          users: PublicUser[];
          groups?: Array<{
            id: string;
            username: string;
            name: string;
            bio?: string | null;
            avatarUrl?: string | null;
            isVerified?: boolean;
            isMember: boolean;
          }>;
        }>(`/api/users/search?q=${encodeURIComponent(q)}`);
        setSearchResults(res.users ?? []);
        setGroupSearchResults(res.groups ?? []);
      } catch {
        setSearchResults([]);
        setGroupSearchResults([]);
      } finally {
        setSearching(false);
      }
    }, 180);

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
      setMobileSearchOpen(false);
      setDesktopSearchFocused(false);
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
    if (window.innerWidth >= 768) {
      desktopSearchRef.current?.focus();
    } else {
      setMobileSearchOpen(true);
      setTimeout(() => mobileSearchRef.current?.focus(), 50);
    }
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
      if (folderTab === 'groups') return Boolean(c.isGroup);
      if (folderTab === 'pinned') return Boolean(pinnedConvIds[c.id] || c.isPinned);
      return true;
    })
    .sort((a, b) => {
      const ap = pinnedConvIds[a.id] || a.isPinned ? 1 : 0;
      const bp = pinnedConvIds[b.id] || b.isPinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.lastMessageAt.localeCompare(a.lastMessageAt);
    });

  const cleanQ = searchQuery.trim().toLowerCase().replace(/^@/, '');
  const matchingLocalConvs = cleanQ
    ? conversations.filter(
        (c) =>
          c.peer.displayName.toLowerCase().includes(cleanQ) ||
          c.peer.username.toLowerCase().includes(cleanQ)
      )
    : [];

  const totalUnread = conversations.reduce((acc, c) => acc + (c.unreadCount > 0 ? 1 : 0), 0);
  const groupCount = conversations.filter((c) => c.isGroup).length;
  const pinnedCount = conversations.filter((c) => pinnedConvIds[c.id] || c.isPinned).length;
  const isBlaze = user?.username === 'blaze' && user?.role === 'SUPER_ADMIN';

  return (
    <aside className="relative h-full w-full flex flex-col bg-[var(--tg-bg)] md:bg-[var(--tg-sidebar)] md:border-r md:border-[var(--tg-border)] select-none transition-colors duration-200">
      {/* ===================================================================== */}
      {/* DESKTOP TOP HEADER: Telegram Desktop / Web K Pill Search + Hamburger  */}
      {/* ===================================================================== */}
      <div className="hidden md:flex h-[56px] px-2.5 items-center gap-2 bg-[var(--tg-header-desktop)] shrink-0">
        {searchQuery ? (
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setSearchResults([]);
              desktopSearchRef.current?.blur();
            }}
            aria-label="Back to chats"
            className="w-9 h-9 rounded-full hover:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] flex items-center justify-center transition cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            aria-label="Open menu"
            className="w-9 h-9 rounded-full hover:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] flex items-center justify-center transition cursor-pointer shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}

        <div
          className={`flex-1 min-w-0 h-[38px] rounded-full px-3 flex items-center gap-2 transition-all border ${
            desktopSearchFocused || searchQuery
              ? 'bg-[var(--tg-sidebar)] border-[var(--tg-accent)] shadow-[0_0_0_1px_var(--tg-accent)]'
              : 'bg-[var(--tg-surface)] border-transparent hover:bg-[var(--tg-surface-hover)]'
          }`}
        >
          <Search
            className={`w-4 h-4 shrink-0 transition-colors ${
              desktopSearchFocused ? 'text-[var(--tg-accent)]' : 'text-[var(--tg-muted)]'
            }`}
          />
          <input
            ref={desktopSearchRef}
            type="text"
            value={searchQuery}
            onFocus={() => setDesktopSearchFocused(true)}
            onBlur={() => setDesktopSearchFocused(false)}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search"
            className="flex-1 min-w-0 bg-transparent text-[14px] text-[var(--tg-text)] placeholder:text-[var(--tg-muted)] focus:outline-none"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                desktopSearchRef.current?.focus();
              }}
              className="p-0.5 rounded-full text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer shrink-0"
              aria-label="Clear search"
            >
              <X className="w-4 h-4" />
            </button>
          ) : (
            <kbd className="hidden lg:inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium text-[var(--tg-muted)] bg-[var(--tg-sidebar)]/80 border border-[var(--tg-border)] shrink-0 whitespace-nowrap">
              Ctrl K
            </kbd>
          )}
        </div>

        <button
          type="button"
          onClick={() => setCreateGroupOpen(true)}
          title="New Encrypted Group"
          aria-label="New Encrypted Group"
          className="w-9 h-9 rounded-full hover:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-accent)] flex items-center justify-center transition cursor-pointer shrink-0"
        >
          <Users className="w-[18px] h-[18px]" />
        </button>
      </div>

      {/* Desktop Folder Tabs Strip */}
      {!searchQuery && (
        <div className="hidden md:flex px-3 items-center gap-0.5 border-b border-[var(--tg-border)] bg-[var(--tg-header-desktop)] shrink-0 overflow-x-auto no-scrollbar">
          {([
            { id: 'all', label: 'All', count: 0 },
            { id: 'unread', label: 'Unread', count: totalUnread },
            { id: 'groups', label: 'Groups', count: groupCount },
            { id: 'pinned', label: 'Pinned', count: pinnedCount > 0 ? pinnedCount : 0 },
          ] as const).map((tab) => {
            const active = folderTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFolderTab(tab.id)}
                className={`relative px-2.5 py-2.5 text-[13px] font-semibold transition cursor-pointer flex items-center gap-1.5 shrink-0 ${
                  active
                    ? 'text-[var(--tg-accent)]'
                    : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
                }`}
              >
                <span>{tab.label}</span>
                {tab.count > 0 && (
                  <span
                    className={`px-1.5 min-w-[18px] h-[18px] rounded-full text-[10px] font-bold flex items-center justify-center tabular-nums ${
                      active
                        ? 'bg-[var(--tg-accent)] text-white'
                        : 'bg-[var(--tg-surface)] text-[var(--tg-muted)]'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
                {active && (
                  <motion.div
                    layoutId="tgDesktopFolderLine"
                    transition={{ type: 'spring', stiffness: 450, damping: 34 }}
                    className="absolute bottom-0 left-1 right-1 h-[3px] rounded-t-full bg-[var(--tg-accent)]"
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* ===================================================================== */}
      {/* MOBILE TOP HEADER: Clean Minimal Header + Rounded Pill Search Bar     */}
      {/* ===================================================================== */}
      <div className="md:hidden bg-[var(--tg-bg)] text-[var(--tg-text)] shrink-0 pt-safe">
        <div className="h-[52px] px-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/logo.png"
              alt="OutPostChat"
              className="w-7 h-7 rounded-xl object-cover shadow-sm shrink-0"
            />
            <span className="text-[21px] font-bold tracking-tight leading-tight truncate">
              OutPostChat
            </span>
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              aria-label="Toggle theme"
              className="w-9 h-9 rounded-full active:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] flex items-center justify-center transition cursor-pointer"
            >
              {theme === 'dark' ? (
                <Sun className="w-[19px] h-[19px]" />
              ) : (
                <Moon className="w-[19px] h-[19px]" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open menu"
              className="w-9 h-9 -mr-1.5 rounded-full active:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] flex items-center justify-center transition cursor-pointer"
            >
              <MoreVertical className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Floating Rounded Pill Search Bar */}
        <div className="px-3.5 pb-2.5">
          <div className="h-10 rounded-full px-3.5 bg-[var(--tg-sidebar)] dark:bg-[#17212B] border border-[var(--tg-border)] flex items-center gap-2.5 shadow-sm">
            {mobileSearchOpen || searchQuery ? (
              <button
                type="button"
                onClick={() => {
                  setMobileSearchOpen(false);
                  setSearchQuery('');
                  mobileSearchRef.current?.blur();
                }}
                aria-label="Close search"
                className="text-[var(--tg-accent)] active:scale-90 transition cursor-pointer shrink-0"
              >
                <ArrowLeft className="w-[18px] h-[18px]" />
              </button>
            ) : (
              <Search className="w-[18px] h-[18px] text-[var(--tg-muted)] shrink-0" />
            )}
            <input
              ref={mobileSearchRef}
              type="text"
              value={searchQuery}
              onFocus={() => setMobileSearchOpen(true)}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Chats or @username"
              className="flex-1 min-w-0 bg-transparent text-[15px] text-[var(--tg-text)] placeholder:text-[var(--tg-muted)] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  mobileSearchRef.current?.focus();
                }}
                aria-label="Clear search"
                className="p-1 rounded-full text-[var(--tg-muted)] active:text-[var(--tg-text)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Mobile Pill Filter Strip */}
        {!mobileSearchOpen && !searchQuery && (
          <div className="px-3.5 pb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {([
              { id: 'all', label: 'All Chats', count: 0 },
              { id: 'unread', label: 'Unread', count: totalUnread },
              { id: 'groups', label: 'Groups', count: groupCount },
              { id: 'pinned', label: 'Pinned', count: pinnedCount },
            ] as const).map((tab) => {
              const active = folderTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    setFolderTab(tab.id);
                  }}
                  className={`px-3 py-1 rounded-full text-[12px] font-semibold flex items-center gap-1.5 transition shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[var(--tg-accent)] text-white shadow-[0_2px_10px_rgba(75,163,250,0.28)]'
                      : 'bg-[var(--tg-sidebar)]/80 text-[var(--tg-muted)] border border-[var(--tg-border)]'
                  }`}
                >
                  <span>{tab.label}</span>
                  {tab.count > 0 && (
                    <span
                      className={`px-1.5 min-w-[16px] h-4 rounded-full text-[10px] font-bold flex items-center justify-center tabular-nums ${
                        active ? 'bg-white/25 text-white' : 'bg-[var(--tg-surface)] text-[var(--tg-muted)]'
                      }`}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Push Notification Opt-in Strip */}
      {showPushPrompt && !isSearching && (
        <div className="mx-2.5 mt-2 px-3 py-2 rounded-xl bg-[var(--tg-accent)]/10 border border-[var(--tg-accent)]/25 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bell className="w-4 h-4 text-[var(--tg-accent)] shrink-0" />
            <span className="text-[11.5px] text-[var(--tg-text)] leading-tight">
              Enable call & message alerts when closed
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleEnablePush}
              className="px-2.5 py-1 rounded-lg bg-[var(--tg-accent)] text-white text-[11px] font-semibold cursor-pointer"
            >
              Enable
            </button>
            <button
              type="button"
              onClick={() => setPushDismissed(true)}
              className="p-1 text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
              aria-label="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* SEARCH RESULTS VIEW (Local Chats + Global @username Directory)        */}
      {/* ===================================================================== */}
      {isSearching ? (
        <div className="flex-1 overflow-y-auto tg-scroll pb-20">
          {matchingLocalConvs.length > 0 && (
            <div>
              <div className="px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--tg-muted)] bg-[var(--tg-surface)]/50">
                Your Chats
              </div>
              {matchingLocalConvs.map((conv) => (
                <div
                  key={conv.id}
                  onClick={() => {
                    setSearchQuery('');
                    setMobileSearchOpen(false);
                    setActiveView('chat');
                    onSelectConversation(conv.id);
                  }}
                  className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-[var(--tg-surface-hover)] cursor-pointer transition"
                >
                  <Avatar
                    username={conv.peer.username}
                    displayName={conv.peer.displayName}
                    avatarUrl={conv.peer.avatarUrl}
                    size="md"
                    online={conv.isBot ? false : Boolean(onlineUserIds[conv.peer.id])}
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[15px] font-semibold truncate flex items-center gap-1">
                      <span className="truncate">{conv.peer.displayName}</span>
                      <VerifiedBadge user={conv.peer} />
                    </div>
                    <div className="text-xs text-[var(--tg-muted)] truncate">
                      @{conv.peer.username}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {(() => {
            const m = /\/join\/([a-f0-9]{16,64})(?:#gk=([^\s&]+))?/i.exec(searchQuery.trim());
            if (!m) return null;
            const parsedToken = m[1];
            const parsedKey = m[2] ? decodeURIComponent(m[2]) : null;
            return (
              <button
                type="button"
                onClick={() => setJoinLinkTarget({ token: parsedToken, rawKey: parsedKey })}
                className="w-full flex items-center gap-3 px-3.5 py-2.5 bg-[var(--tg-accent)]/12 hover:bg-[var(--tg-accent)]/20 text-[var(--tg-accent)] font-semibold text-sm border-b border-[var(--tg-border)] transition cursor-pointer"
              >
                <span className="w-9 h-9 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shrink-0">
                  <Users className="w-4 h-4" />
                </span>
                <span>Join Group via Invite Link</span>
              </button>
            );
          })()}

          <button
            type="button"
            onClick={() => {
              setMobileSearchOpen(false);
              setCreateGroupOpen(true);
            }}
            className="w-full flex items-center gap-3 px-3.5 py-2.5 hover:bg-[var(--tg-surface-hover)] text-[var(--tg-accent)] font-semibold text-sm border-b border-[var(--tg-border)] transition cursor-pointer"
          >
            <span className="w-9 h-9 rounded-full bg-[var(--tg-accent)]/15 flex items-center justify-center shrink-0">
              <Users className="w-4 h-4" />
            </span>
            <span>New Encrypted Group</span>
          </button>

          {groupSearchResults.length > 0 && (
            <div className="mb-1">
              <div className="px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--tg-muted)] bg-[var(--tg-surface)]/50">
                Groups
              </div>
              {groupSearchResults.map((g) => (
                <div
                  key={g.id}
                  onClick={() => {
                    if (g.isMember) {
                      setSearchQuery('');
                      setSearchResults([]);
                      setGroupSearchResults([]);
                      setMobileSearchOpen(false);
                      setDesktopSearchFocused(false);
                      setActiveView('chat');
                      onSelectConversation(g.id);
                    } else {
                      pushToast(
                        `@${g.username} is private E2EE — ask an admin to add you`,
                        'info'
                      );
                    }
                  }}
                  className="flex items-center gap-3 px-3.5 py-2.5 hover:bg-[var(--tg-surface-hover)] transition cursor-pointer"
                >
                  <Avatar
                    username={g.username}
                    displayName={g.name}
                    avatarUrl={g.avatarUrl ?? undefined}
                    size="md"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[15px] font-semibold truncate flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5 text-[var(--tg-accent)] shrink-0" />
                      <span className="truncate">{g.name}</span>
                      <VerifiedBadge user={{ username: g.username, isVerified: g.isVerified }} />
                    </div>
                    <div className="text-xs text-[var(--tg-muted)] truncate">
                      @{g.username} • {g.isMember ? 'Joined' : 'Private E2EE Group'}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--tg-muted)] bg-[var(--tg-surface)]/50">
            {searchQuery.trim()
              ? searching
                ? 'Searching global directory...'
                : 'Global Search'
              : 'Type any @username to message or call'}
          </div>

          {searchQuery.trim() && searchResults.length === 0 && groupSearchResults.length === 0 && !searching ? (
            <div className="text-xs text-[var(--tg-muted)] text-center py-12 px-4">
              No matching <span className="text-[var(--tg-accent)]">@username</span> found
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
                  className="p-2.5 rounded-full bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-500 dark:text-emerald-400 transition cursor-pointer"
                >
                  <Phone className="w-4 h-4" />
                </button>
              </div>
            ))
          )}
        </div>
      ) : (
        /* =================================================================== */
        /* CHAT LIST ROWS (Distinct Desktop rounded steel-blue vs Mobile full) */
        /* =================================================================== */
        <div className="flex-1 overflow-y-auto tg-scroll py-1 pb-28 md:pb-24">
          {conversationsError && sortedConversations.length > 0 && (
            <div className="mx-3 my-1.5 px-3 py-2 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-between gap-2 text-xs text-rose-400">
              <span className="truncate">{conversationsError}</span>
              {onRefreshConversations && (
                <button
                  type="button"
                  onClick={onRefreshConversations}
                  className="px-2.5 py-1 rounded-lg bg-rose-500 text-white font-semibold shrink-0 cursor-pointer"
                >
                  Retry
                </button>
              )}
            </div>
          )}
          {sortedConversations.length === 0 ? (
            conversationsLoading || (!conversationsLoaded && !conversationsError) ? (
              <div className="py-2 px-2 space-y-1">
                {Array.from({ length: 7 }).map((_, i) => (
                  <div
                    key={i}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl animate-pulse"
                    style={{ animationDelay: `${i * 55}ms` }}
                  >
                    <div className="w-12 h-12 rounded-full bg-[var(--tg-surface)] shrink-0" />
                    <div className="flex-1 min-w-0 space-y-2">
                      <div className="flex items-center justify-between gap-4">
                        <div className="h-3.5 w-28 rounded-full bg-[var(--tg-surface)]" />
                        <div className="h-2.5 w-10 rounded-full bg-[var(--tg-surface)]" />
                      </div>
                      <div className="h-3 w-44 max-w-[85%] rounded-full bg-[var(--tg-surface)]/75" />
                    </div>
                  </div>
                ))}
              </div>
            ) : conversationsError ? (
              <div className="flex flex-col items-center justify-center text-center px-6 py-20">
                <ShieldAlert className="w-10 h-10 text-rose-400 mb-3" />
                <p className="text-[15px] font-semibold">Could not load chats</p>
                <p className="text-xs text-[var(--tg-muted)] mt-1 max-w-[240px] leading-relaxed">
                  {conversationsError}
                </p>
                {onRefreshConversations && (
                  <button
                    type="button"
                    onClick={onRefreshConversations}
                    className="mt-4 px-4 py-2 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-xs font-semibold cursor-pointer transition"
                  >
                    Retry Now
                  </button>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center text-center px-6 py-20">
                <img
                  src="/logo.png"
                  alt="OutPostChat"
                  className="w-16 h-16 rounded-2xl opacity-90 mb-4 shadow-lg"
                />
                <p className="text-[15px] font-semibold">No chats here yet</p>
                <p className="text-xs text-[var(--tg-muted)] mt-1 max-w-[230px] leading-relaxed">
                  Search any <span className="text-[var(--tg-accent)] font-medium">@username</span> or tap the pencil button to start an encrypted chat.
                </p>
              </div>
            )
          ) : (
            sortedConversations.map((conv) => {
              const isSelected = conv.id === activeConversationId;
              const isOnline = conv.isBot || conv.isGroup ? false : Boolean(onlineUserIds[conv.peer.id]);
              const isTyping = Boolean(typingByConv[conv.id]);
              const isRecording = Boolean(recordingByConv[conv.id]);
              const isPinned = Boolean(pinnedConvIds[conv.id] || conv.isPinned);
              const isMuted = Boolean(mutedConvIds[conv.id]);
              const lm = conv.lastMessage;
              const isOwnLast = lm?.senderId === user?.id;
              const preview = previewMeta(conv);

              return (
                <div
                  key={conv.id}
                  onClick={() => {
                    setActiveView('chat');
                    onSelectConversation(conv.id);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({
                      conv,
                      x: Math.min(e.clientX, window.innerWidth - 210),
                      y: Math.min(e.clientY, window.innerHeight - 200),
                    });
                  }}
                  onTouchStart={() => {
                    longPressTimerRef.current = window.setTimeout(() => {
                      triggerHaptic('medium');
                      setMobileSheetConv(conv);
                    }, 460);
                  }}
                  onTouchEnd={() => {
                    if (longPressTimerRef.current) {
                      window.clearTimeout(longPressTimerRef.current);
                      longPressTimerRef.current = null;
                    }
                  }}
                  onTouchMove={() => {
                    if (longPressTimerRef.current) {
                      window.clearTimeout(longPressTimerRef.current);
                      longPressTimerRef.current = null;
                    }
                  }}
                  className={`group relative flex items-center gap-3 px-3.5 py-2.5 md:mx-2 md:my-0.5 md:px-2.5 md:py-2 md:rounded-[14px] cursor-pointer transition-all duration-150 active:scale-[0.985] ${
                    isSelected
                      ? 'md:bg-gradient-to-r md:from-[#2F88E8] md:to-[#2474CE] md:text-[var(--tg-active-row-text)] md:shadow-[0_6px_18px_rgba(47,136,232,0.28)] bg-[var(--tg-surface)]'
                      : 'hover:bg-[var(--tg-surface-hover)] active:bg-[var(--tg-surface)]'
                  }`}
                >
                  <Avatar
                    username={conv.peer.username}
                    displayName={conv.peer.displayName}
                    avatarUrl={conv.peer.avatarUrl}
                    size="md"
                    online={conv.isBot ? false : isOnline}
                    ringClass={
                      isSelected
                        ? 'md:ring-[var(--tg-active-row)] ring-[var(--tg-surface)]'
                        : 'ring-[var(--tg-sidebar)]'
                    }
                  />

                  <div className="flex-1 min-w-0 py-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold truncate flex items-center gap-1">
                        {conv.isGroup && (
                          <Users
                            className={`w-3.5 h-3.5 shrink-0 ${
                              isSelected ? 'md:text-white/90 text-[var(--tg-accent)]' : 'text-[var(--tg-accent)]'
                            }`}
                          />
                        )}
                        <span className="truncate">{conv.peer.displayName}</span>
                        {isVerifiedAccount(conv.peer) ? (
                          <VerifiedBadge user={conv.peer} inverted={isSelected} />
                        ) : !conv.isGroup ? (
                          <Lock
                            className={`w-3 h-3 shrink-0 ${
                              isSelected
                                ? 'md:text-white/80 text-emerald-500 dark:text-emerald-400'
                                : 'text-emerald-500 dark:text-emerald-400/90'
                            }`}
                          />
                        ) : null}
                        {isMuted && (
                          <BellOff
                            className={`w-3.5 h-3.5 shrink-0 ${
                              isSelected ? 'md:text-white/75 text-[var(--tg-muted)]' : 'text-[var(--tg-muted)]'
                            }`}
                          />
                        )}
                      </span>

                      <div className="flex items-center gap-1 shrink-0">
                        {isOwnLast && lm && (
                          <span
                            className={
                              isSelected
                                ? 'md:text-white/90 text-[var(--tg-tick-read)]'
                                : lm.status === 'read'
                                ? 'text-[var(--tg-tick-read)]'
                                : 'text-[var(--tg-muted)]'
                            }
                          >
                            {lm.status === 'read' || lm.status === 'delivered' ? (
                              <CheckCheck className="w-3.5 h-3.5" />
                            ) : (
                              <Check className="w-3.5 h-3.5" />
                            )}
                          </span>
                        )}
                        <span
                          className={`text-[11.5px] tabular-nums ${
                            isSelected
                              ? 'md:text-white/85 text-[var(--tg-muted)]'
                              : 'text-[var(--tg-muted)]'
                          }`}
                        >
                          {formatListTime(conv.lastMessageAt)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <div
                        className={`text-[13.5px] truncate flex items-center gap-1 min-w-0 ${
                          isRecording || isTyping
                            ? isSelected
                              ? 'md:text-white text-[var(--tg-accent)] font-medium'
                              : 'text-[var(--tg-accent)] font-medium'
                            : isSelected
                            ? 'md:text-white/90 text-[var(--tg-muted)]'
                            : 'text-[var(--tg-muted)]'
                        }`}
                      >
                        {isRecording ? (
                          <span className="truncate">recording voice message...</span>
                        ) : isTyping ? (
                          <span className="inline-flex items-center gap-1">
                            <span>typing</span>
                            <span className="inline-flex items-center gap-0.5 pt-1">
                              <span className="w-1 h-1 rounded-full bg-current tg-dot-1" />
                              <span className="w-1 h-1 rounded-full bg-current tg-dot-2" />
                              <span className="w-1 h-1 rounded-full bg-current tg-dot-3" />
                            </span>
                          </span>
                        ) : (
                          <>
                            {preview.icon === 'photo' && <ImageIcon className="w-3.5 h-3.5 shrink-0 opacity-80" />}
                            {preview.icon === 'video' && <Video className="w-3.5 h-3.5 shrink-0 opacity-80" />}
                            {preview.icon === 'voice' && <Mic className="w-3.5 h-3.5 shrink-0 opacity-80" />}
                            {preview.icon === 'file' && <FileText className="w-3.5 h-3.5 shrink-0 opacity-80" />}
                            {preview.icon === 'sticker' && <Sparkles className="w-3.5 h-3.5 shrink-0 opacity-80" />}
                            {preview.tag && (
                              <span
                                className={`font-medium shrink-0 ${
                                  isSelected
                                    ? 'md:text-white text-[var(--tg-accent)]'
                                    : 'text-[var(--tg-accent)]'
                                }`}
                              >
                                {preview.tag}
                                {preview.text ? ':' : ''}
                              </span>
                            )}
                            <span className="truncate">{preview.text}</span>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isPinned && conv.unreadCount === 0 && (
                          <Pin
                            className={`w-3.5 h-3.5 rotate-45 ${
                              isSelected
                                ? 'md:text-white/75 text-[var(--tg-muted)]'
                                : 'text-[var(--tg-muted)]/75'
                            }`}
                          />
                        )}
                        {conv.unreadCount > 0 && (
                          <span
                            className={`px-1.5 min-w-[20px] h-5 rounded-full text-[11px] font-bold flex items-center justify-center tabular-nums ${
                              isSelected
                                ? 'md:bg-white md:text-[var(--tg-active-row)] bg-[var(--tg-accent)] text-white'
                                : isMuted
                                ? 'bg-[var(--tg-unread-muted)] text-white'
                                : 'bg-[var(--tg-accent)] text-white'
                            }`}
                          >
                            {conv.unreadCount}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Authentic Telegram Mobile Indented Hairline Divider */}
                  <span className="md:hidden pointer-events-none absolute bottom-0 right-0 left-[74px] h-px bg-[var(--tg-border)]" />
                </div>
              );
            })
          )}
        </div>
      )}

      {/* Floating Action Button (Positioned above bottom pill on Mobile) */}
      {!isSearching && (
        <motion.button
          whileTap={{ scale: 0.9 }}
          whileHover={{ scale: 1.05 }}
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            openSearchMode();
          }}
          aria-label="New encrypted message"
          title="New encrypted chat (Ctrl+K)"
          className="absolute bottom-[calc(86px+env(safe-area-inset-bottom))] right-4 md:bottom-5 md:right-5 z-20 w-[54px] h-[54px] md:w-12 md:h-12 rounded-full bg-gradient-to-tr from-[#267CE0] to-[#4CA6FB] hover:brightness-110 text-white shadow-[0_8px_24px_rgba(47,136,232,0.45)] flex items-center justify-center transition-all cursor-pointer ring-1 ring-white/15"
        >
          <MessageSquarePlus className="w-[22px] h-[22px] md:hidden" />
          <Edit3 className="hidden md:block w-5 h-5" />
        </motion.button>
      )}

      {/* Mobile Floating Glass Pill Bottom Nav (Chats / Privacy / Settings / Profile) */}
      {!isSearching && (
        <nav
          aria-label="Primary navigation"
          className="md:hidden absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 right-3 z-20 h-[62px] rounded-[28px] tg-glass border border-[var(--tg-border)] shadow-[0_14px_38px_rgba(0,0,0,0.45)] flex items-center justify-around px-1.5"
        >
          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              setFolderTab('all');
            }}
            className={`relative flex-1 h-[48px] rounded-[22px] flex flex-col items-center justify-center gap-0.5 transition active:scale-95 cursor-pointer ${
              folderTab !== 'groups'
                ? 'text-[var(--tg-accent)]'
                : 'text-[var(--tg-muted)]'
            }`}
          >
            {folderTab !== 'groups' && (
              <motion.span
                layoutId="tgMobileNavPill"
                transition={{ type: 'spring', stiffness: 440, damping: 32 }}
                className="absolute inset-0 rounded-[22px] bg-[var(--tg-accent)]/15 -z-10"
              />
            )}
            <div className="relative">
              <MessageCircle className="w-[21px] h-[21px]" />
              {totalUnread > 0 && (
                <span className="absolute -top-1.5 -right-2.5 px-1.5 min-w-[17px] h-[17px] rounded-full bg-[var(--tg-accent)] text-white text-[10px] font-bold flex items-center justify-center tabular-nums shadow-sm">
                  {totalUnread > 99 ? '99+' : totalUnread}
                </span>
              )}
            </div>
            <span className="text-[11px] font-semibold leading-none">Chats</span>
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onOpenPrivacy();
            }}
            className="flex-1 h-[48px] rounded-[22px] flex flex-col items-center justify-center gap-0.5 text-[var(--tg-muted)] active:scale-95 active:bg-[var(--tg-surface)] transition cursor-pointer"
          >
            <ShieldCheck className="w-[21px] h-[21px]" />
            <span className="text-[11px] font-medium leading-none">Privacy</span>
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              setDrawerOpen(true);
            }}
            className="flex-1 h-[48px] rounded-[22px] flex flex-col items-center justify-center gap-0.5 text-[var(--tg-muted)] active:scale-95 active:bg-[var(--tg-surface)] transition cursor-pointer"
          >
            <Settings className="w-[21px] h-[21px]" />
            <span className="text-[11px] font-medium leading-none">Menu</span>
          </button>

          <button
            type="button"
            onClick={() => {
              triggerHaptic('selection');
              onOpenProfile();
            }}
            className="flex-1 h-[48px] rounded-[22px] flex flex-col items-center justify-center gap-0.5 text-[var(--tg-muted)] active:scale-95 active:bg-[var(--tg-surface)] transition cursor-pointer"
          >
            <div className="w-[22px] h-[22px] rounded-full overflow-hidden ring-1 ring-[var(--tg-border)] flex items-center justify-center bg-[var(--tg-accent)]/20 text-[var(--tg-accent)] text-[10px] font-bold">
              {user?.avatarUrl ? (
                <img
                  src={user.avatarUrl}
                  alt={user.displayName}
                  className="w-full h-full object-cover"
                />
              ) : (
                <span>
                  {(user?.displayName || user?.username || 'O').slice(0, 1).toUpperCase()}
                </span>
              )}
            </div>
            <span className="text-[11px] font-medium leading-none">Profile</span>
          </button>
        </nav>
      )}

      {/* Desktop Right-Click Chat Row Context Menu */}
      <AnimatePresence>
        {contextMenu && (
          <motion.div
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.94 }}
            transition={{ duration: 0.12 }}
            style={{ top: contextMenu.y, left: contextMenu.x }}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 w-48 rounded-xl bg-[var(--tg-sidebar)]/95 backdrop-blur-xl border border-[var(--tg-border)] shadow-[0_12px_36px_rgba(0,0,0,0.35)] p-1.5 text-[13px]"
          >
            <button
              type="button"
              onClick={() => {
                togglePinConversation(contextMenu.conv.id);
                setContextMenu(null);
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg hover:bg-[var(--tg-surface)] transition cursor-pointer"
            >
              {pinnedConvIds[contextMenu.conv.id] ? (
                <>
                  <PinOff className="w-4 h-4 text-[var(--tg-muted)]" /> Unpin Chat
                </>
              ) : (
                <>
                  <Pin className="w-4 h-4 text-[var(--tg-accent)]" /> Pin to Top
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                toggleMuteConversation(contextMenu.conv.id);
                setContextMenu(null);
              }}
              className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg hover:bg-[var(--tg-surface)] transition cursor-pointer"
            >
              {mutedConvIds[contextMenu.conv.id] ? (
                <>
                  <Bell className="w-4 h-4 text-emerald-400" /> Unmute
                </>
              ) : (
                <>
                  <BellOff className="w-4 h-4 text-[var(--tg-muted)]" /> Mute Alerts
                </>
              )}
            </button>
            {!contextMenu.conv.isBot && !contextMenu.conv.isGroup && (
              <button
                type="button"
                onClick={() => {
                  onStartDirectCall(contextMenu.conv.id, contextMenu.conv.peer);
                  setContextMenu(null);
                }}
                className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg hover:bg-[var(--tg-surface)] transition cursor-pointer"
              >
                <Phone className="w-4 h-4 text-emerald-500" /> Voice Call
              </button>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile Long-Press Action Sheet */}
      <AnimatePresence>
        {mobileSheetConv && (
          <div
            onClick={() => setMobileSheetConv(null)}
            className="md:hidden fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px] flex items-end"
          >
            <motion.div
              onClick={(e) => e.stopPropagation()}
              initial={{ y: '100%' }}
              animate={{ y: 0 }}
              exit={{ y: '100%' }}
              transition={{ type: 'spring', damping: 30, stiffness: 340 }}
              className="w-full rounded-t-3xl bg-[var(--tg-sidebar)] border-t border-[var(--tg-border)] p-4 pb-safe shadow-2xl"
            >
              <div className="w-10 h-1 rounded-full bg-[var(--tg-muted)]/30 mx-auto mb-3" />
              <div className="flex items-center gap-3 px-2 pb-3 mb-2 border-b border-[var(--tg-border)]">
                <Avatar
                  username={mobileSheetConv.peer.username}
                  displayName={mobileSheetConv.peer.displayName}
                  avatarUrl={mobileSheetConv.peer.avatarUrl}
                  size="sm"
                />
                <div className="min-w-0">
                  <div className="text-sm font-bold truncate">
                    {mobileSheetConv.peer.displayName}
                  </div>
                  <div className="text-xs text-[var(--tg-muted)]">
                    @{mobileSheetConv.peer.username}
                  </div>
                </div>
              </div>
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    togglePinConversation(mobileSheetConv.id);
                    setMobileSheetConv(null);
                  }}
                  className="w-full flex items-center gap-3 px-3 py-3 rounded-xl active:bg-[var(--tg-surface)] text-sm font-medium cursor-pointer"
                >
                  <Pin className="w-4 h-4 text-[var(--tg-accent)]" />
                  {pinnedConvIds[mobileSheetConv.id] ? 'Unpin Chat' : 'Pin to Top'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    toggleMuteConversation(mobileSheetConv.id);
                    setMobileSheetConv(null);
                  }}
                  className="w-full flex items-center gap-3 px-3 py-3 rounded-xl active:bg-[var(--tg-surface)] text-sm font-medium cursor-pointer"
                >
                  {mutedConvIds[mobileSheetConv.id] ? (
                    <Bell className="w-4 h-4 text-emerald-400" />
                  ) : (
                    <BellOff className="w-4 h-4 text-amber-400" />
                  )}
                  {mutedConvIds[mobileSheetConv.id] ? 'Unmute Notifications' : 'Mute Notifications'}
                </button>
                {!mobileSheetConv.isBot && !mobileSheetConv.isGroup && (
                  <button
                    type="button"
                    onClick={() => {
                      onStartDirectCall(mobileSheetConv.id, mobileSheetConv.peer);
                      setMobileSheetConv(null);
                    }}
                    className="w-full flex items-center gap-3 px-3 py-3 rounded-xl active:bg-[var(--tg-surface)] text-sm font-medium cursor-pointer"
                  >
                    <Phone className="w-4 h-4 text-emerald-500" />
                    Start Encrypted Voice Call
                  </button>
                )}
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Slide-out Telegram Hamburger Drawer */}
      <AnimatePresence>
        {drawerOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18 }}
              onClick={() => setDrawerOpen(false)}
              className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px]"
            />
            <motion.div
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ type: 'spring', damping: 30, stiffness: 320 }}
              className="fixed top-0 left-0 bottom-0 z-50 w-[285px] bg-[var(--tg-sidebar)] border-r border-[var(--tg-border)] shadow-2xl flex flex-col"
            >
              {/* Telegram Drawer Header */}
              <div className="px-5 pt-6 pb-4 bg-[#517DA2] dark:bg-gradient-to-br dark:from-[#1E2C3A] dark:to-[#15202B] text-white pt-safe">
                <div className="flex items-start justify-between mb-4">
                  <button
                    type="button"
                    onClick={() => {
                      setDrawerOpen(false);
                      onOpenProfile();
                    }}
                    className="cursor-pointer rounded-full hover:opacity-90 transition"
                  >
                    <Avatar
                      username={user?.username ?? 'op'}
                      displayName={user?.displayName ?? 'Operator'}
                      avatarUrl={user?.avatarUrl}
                      size="lg"
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                    className="p-2 rounded-full bg-white/12 hover:bg-white/20 active:scale-90 transition cursor-pointer"
                    title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Night Mode'}
                  >
                    {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                  </button>
                </div>
                <div className="font-semibold text-[16px] truncate flex items-center gap-1.5">
                  <span className="truncate">{user?.displayName}</span>
                  <VerifiedBadge user={user} inverted />
                </div>
                <div className="text-[12.5px] text-white/80 dark:text-[#7FB5EC] flex items-center gap-1 mt-0.5">
                  <Lock className="w-3 h-3" />@{user?.username}
                </div>
              </div>

              {/* Telegram Drawer Items */}
              <div className="flex-1 py-2 px-2 space-y-0.5 overflow-y-auto tg-scroll">
                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    onOpenProfile();
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-2.5 rounded-xl text-[14px] font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#3390EC] text-white flex items-center justify-center shrink-0">
                    <User className="w-4 h-4" />
                  </span>
                  My Profile
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    openSearchMode();
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-2.5 rounded-xl text-[14px] font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#4FAE4E] text-white flex items-center justify-center shrink-0">
                    <Edit3 className="w-4 h-4" />
                  </span>
                  New Encrypted Chat
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    setCreateGroupOpen(true);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-2.5 rounded-xl text-[14px] font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#0EA5E9] text-white flex items-center justify-center shrink-0">
                    <Users className="w-4 h-4" />
                  </span>
                  New Encrypted Group
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDrawerOpen(false);
                    onOpenPrivacy();
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-2.5 rounded-xl text-[14px] font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="w-7 h-7 rounded-lg bg-[#F59E0B] text-white flex items-center justify-center shrink-0">
                    <Shield className="w-4 h-4" />
                  </span>
                  Privacy &amp; Wallpaper
                </button>

                <button
                  type="button"
                  onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
                  className="w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-[14px] font-medium hover:bg-[var(--tg-surface)] transition cursor-pointer"
                >
                  <span className="flex items-center gap-3.5">
                    <span className="w-7 h-7 rounded-lg bg-[#6366F1] text-white flex items-center justify-center shrink-0">
                      {theme === 'dark' ? (
                        <Moon className="w-4 h-4" />
                      ) : (
                        <Sun className="w-4 h-4" />
                      )}
                    </span>
                    Night Mode
                  </span>
                  <span
                    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                      theme === 'dark' ? 'bg-[var(--tg-accent)]' : 'bg-slate-400/40'
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        theme === 'dark' ? 'translate-x-4.5' : 'translate-x-1'
                      }`}
                    />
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
                    className="w-full flex items-center gap-3.5 px-3 py-2.5 rounded-xl text-[14px] bg-amber-500/10 hover:bg-amber-500/20 text-amber-500 dark:text-amber-400 font-semibold transition cursor-pointer mt-1"
                  >
                    <span className="w-7 h-7 rounded-lg bg-amber-500 text-white flex items-center justify-center shrink-0">
                      <ShieldAlert className="w-4 h-4" />
                    </span>
                    Blaze Command Center
                  </button>
                )}

                <AppDownloadLinks variant="drawer" />
              </div>

              <div className="p-3 border-t border-[var(--tg-border)] pb-safe">
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-[13.5px] font-medium text-rose-500 dark:text-rose-400 hover:bg-rose-500/10 transition cursor-pointer"
                >
                  <LogOut className="w-4 h-4" />
                  Lock Keys &amp; Sign Out
                </button>
                <div className="flex items-center justify-between px-3 pt-2.5 text-[11px] text-[var(--tg-muted)]">
                  <span className="flex items-center gap-1.5 font-medium">
                    <img src="/logo.png" alt="" className="w-4 h-4 rounded" />
                    OutPostChat Web
                  </span>
                  <span className="text-emerald-500 dark:text-emerald-400 font-medium">
                    36h E2EE
                  </span>
                </div>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {createGroupOpen && (
        <CreateGroupModal
          onClose={() => setCreateGroupOpen(false)}
          onCreated={(conv) => {
            upsertConversation(conv);
            setCreateGroupOpen(false);
            setSearchQuery('');
            setSearchResults([]);
            setGroupSearchResults([]);
            setMobileSearchOpen(false);
            setDesktopSearchFocused(false);
            setActiveView('chat');
            onSelectConversation(conv.id);
          }}
        />
      )}

      {joinLinkTarget && (
        <JoinGroupModal
          token={joinLinkTarget.token}
          rawKey={joinLinkTarget.rawKey}
          onJoined={(conv) => {
            setJoinLinkTarget(null);
            setSearchQuery('');
            setSearchResults([]);
            setGroupSearchResults([]);
            setMobileSearchOpen(false);
            setDesktopSearchFocused(false);
            setActiveView('chat');
            onSelectConversation(conv.id);
          }}
          onClose={() => setJoinLinkTarget(null)}
        />
      )}
    </aside>
  );
};
