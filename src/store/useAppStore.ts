import { create } from 'zustand';
import type {
  ActiveCallInfo,
  AuthSessionUser,
  ChatMessage,
  ConversationSummary,
  DecryptedPrivateKeys,
  PrivacySettings,
  SystemBannerState,
  ThemeMode,
  WallpaperStyle,
} from '../types';

export interface ToastItem {
  id: string;
  title: string;
  tone: 'info' | 'warning' | 'danger' | 'success';
}

interface AppState {
  user: AuthSessionUser | null;
  privateKeys: DecryptedPrivateKeys | null;
  needsKeyUnlock: boolean;
  authChecked: boolean;

  conversations: ConversationSummary[];
  conversationsLoading: boolean;
  conversationsLoaded: boolean;
  conversationsError: string | null;
  activeConversationId: string | null;
  messagesByConv: Record<string, ChatMessage[]>;
  loadingMessagesByConv: Record<string, boolean>;
  typingByConv: Record<string, boolean>;
  recordingByConv: Record<string, boolean>;
  pinnedMessageByConv: Record<string, string | null>;
  onlineUserIds: Record<string, boolean>;
  pinnedConvIds: Record<string, boolean>;
  mutedConvIds: Record<string, boolean>;
  keyChangesByPeerId: Record<
    string,
    { previousFingerprint: string; newFingerprint: string; detectedAt: number }
  >;
  verifiedPinsVersion: number;

  // Derived conversation keys cached in memory ONLY (never persisted to disk)
  conversationKeys: Record<string, CryptoKey>;
  rawGroupKeys: Record<string, string>;

  // UI & Theme
  theme: ThemeMode;
  wallpaper: WallpaperStyle;
  privacy: PrivacySettings;
  isScreenBlurred: boolean;
  privacyReason: string | null;
  activeView: 'chat' | 'admin';

  // Active Voice Call
  activeCall: ActiveCallInfo | null;

  // System banner / state
  systemState: SystemBannerState;
  toasts: ToastItem[];
  pendingRecoveryKit: {
    phrase: string;
    opkeyContent: string;
    username: string;
    createdAt: string;
  } | null;

  // Actions
  setAuthUser: (user: AuthSessionUser | null, keys?: DecryptedPrivateKeys | null) => void;
  setPrivateKeys: (keys: DecryptedPrivateKeys | null) => void;
  setNeedsKeyUnlock: (val: boolean) => void;
  setAuthChecked: (val: boolean) => void;
  setConversations: (convs: ConversationSummary[]) => void;
  setConversationsLoading: (val: boolean) => void;
  setConversationsError: (err: string | null) => void;
  upsertConversation: (conv: ConversationSummary) => void;
  setActiveConversationId: (id: string | null) => void;
  setMessages: (convId: string, msgs: ChatMessage[]) => void;
  setConvLoadingMessages: (convId: string, loading: boolean) => void;
  appendOrUpdateMessage: (convId: string, msg: ChatMessage) => void;
  removeMessage: (convId: string, messageId: string) => void;
  setTyping: (convId: string, isTyping: boolean) => void;
  setRecording: (convId: string, isRecording: boolean) => void;
  setPinnedMessage: (convId: string, messageId: string | null) => void;
  setOnlineUsers: (map: Record<string, boolean>) => void;
  togglePinConversation: (convId: string) => void;
  toggleMuteConversation: (convId: string) => void;
  setPeerKeyChange: (
    peerId: string,
    change: { previousFingerprint: string; newFingerprint: string; detectedAt: number } | null
  ) => void;
  bumpVerifiedPinsVersion: () => void;
  setConversationKey: (convId: string, key: CryptoKey) => void;
  setRawGroupKey: (groupId: string, rawKeyBase64: string) => void;
  setTheme: (theme: ThemeMode) => void;
  setWallpaper: (wallpaper: WallpaperStyle) => void;
  updatePrivacy: (patch: Partial<PrivacySettings>) => void;
  setScreenBlurred: (blurred: boolean, reason?: string | null) => void;
  setActiveView: (view: 'chat' | 'admin') => void;
  setActiveCall: (call: ActiveCallInfo | null) => void;
  updateActiveCall: (patch: Partial<ActiveCallInfo>) => void;
  setSystemState: (state: SystemBannerState) => void;
  pushToast: (title: string, tone?: ToastItem['tone']) => void;
  dismissToast: (id: string) => void;
  setPendingRecoveryKit: (
    kit: { phrase: string; opkeyContent: string; username: string; createdAt: string } | null
  ) => void;
  resetSessionState: () => void;
}

const DEFAULT_PRIVACY: PrivacySettings = {
  blurOnWindowLeave: true,
  blockScreenshots: true,
  showWatermark: false,
  notificationsEnabled: false,
};

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('outpost_theme');
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export const useAppStore = create<AppState>((set) => ({
  user: null,
  privateKeys: null,
  needsKeyUnlock: false,
  authChecked: false,

  conversations: [],
  conversationsLoading: false,
  conversationsLoaded: false,
  conversationsError: null,
  activeConversationId: null,
  messagesByConv: {},
  loadingMessagesByConv: {},
  typingByConv: {},
  recordingByConv: {},
  pinnedMessageByConv: {},
  onlineUserIds: {},
  pinnedConvIds: {},
  mutedConvIds: {},
  keyChangesByPeerId: {},
  verifiedPinsVersion: 0,
  conversationKeys: {},
  rawGroupKeys: {},

  theme: readInitialTheme(),
  wallpaper: 'telegram-doodles',
  privacy: DEFAULT_PRIVACY,
  isScreenBlurred: false,
  privacyReason: null,
  activeView: 'chat',

  activeCall: null,
  systemState: {
    maintenanceMode: false,
    registrationOpen: true,
    broadcastBanner: '',
  },
  toasts: [],
  pendingRecoveryKit: null,

  setAuthUser: (user, keys) =>
    set((s) => ({
      user,
      privateKeys: keys !== undefined ? keys : s.privateKeys,
      needsKeyUnlock: Boolean(user && !(keys ?? s.privateKeys)),
    })),

  setPrivateKeys: (privateKeys) =>
    set({
      privateKeys,
      needsKeyUnlock: false,
    }),

  setNeedsKeyUnlock: (needsKeyUnlock) => set({ needsKeyUnlock }),
  setAuthChecked: (authChecked) => set({ authChecked }),

  setConversations: (conversations) =>
    set({
      conversations,
      conversationsLoaded: true,
      conversationsLoading: false,
      conversationsError: null,
    }),
  setConversationsLoading: (conversationsLoading) => set({ conversationsLoading }),
  setConversationsError: (conversationsError) => set({ conversationsError }),

  upsertConversation: (conv) =>
    set((s) => {
      const idx = s.conversations.findIndex((c) => c.id === conv.id);
      const next = [...s.conversations];
      if (idx >= 0) {
        next[idx] = { ...next[idx], ...conv };
      } else {
        next.unshift(conv);
      }
      next.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
      return { conversations: next };
    }),

  setActiveConversationId: (activeConversationId) =>
    set((s) => ({
      activeConversationId,
      conversations: s.conversations.map((c) =>
        c.id === activeConversationId ? { ...c, unreadCount: 0 } : c
      ),
    })),

  setMessages: (convId, msgs) =>
    set((s) => ({
      messagesByConv: {
        ...s.messagesByConv,
        [convId]: msgs,
      },
      loadingMessagesByConv: {
        ...s.loadingMessagesByConv,
        [convId]: false,
      },
    })),

  setConvLoadingMessages: (convId, loading) =>
    set((s) =>
      Boolean(s.loadingMessagesByConv[convId]) === loading
        ? s
        : {
            loadingMessagesByConv: {
              ...s.loadingMessagesByConv,
              [convId]: loading,
            },
          }
    ),

  appendOrUpdateMessage: (convId, msg) =>
    set((s) => {
      const existing = s.messagesByConv[convId] ?? [];
      const idx = existing.findIndex(
        (m) => m.id === msg.id || m.clientMsgId === msg.clientMsgId
      );
      const nextList = [...existing];
      if (idx >= 0) {
        nextList[idx] = { ...nextList[idx], ...msg };
      } else {
        nextList.push(msg);
      }
      nextList.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      const updatedConvs = s.conversations
        .map((c) => {
          if (c.id !== convId) return c;
          const isIncomingUnread =
            msg.senderId !== s.user?.id &&
            s.activeConversationId !== convId &&
            idx === -1;
          return {
            ...c,
            lastMessage: msg,
            lastMessageAt: msg.createdAt > c.lastMessageAt ? msg.createdAt : c.lastMessageAt,
            unreadCount: isIncomingUnread ? c.unreadCount + 1 : c.unreadCount,
          };
        })
        .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));

      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: nextList,
        },
        conversations: updatedConvs,
      };
    }),

  removeMessage: (convId, messageId) =>
    set((s) => {
      const filtered = (s.messagesByConv[convId] ?? []).filter((m) => m.id !== messageId);
      const last = filtered[filtered.length - 1] ?? null;
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: filtered,
        },
        conversations: s.conversations.map((c) =>
          c.id === convId && c.lastMessage?.id === messageId ? { ...c, lastMessage: last } : c
        ),
      };
    }),

  setTyping: (convId, isTyping) =>
    set((s) => ({
      typingByConv: {
        ...s.typingByConv,
        [convId]: isTyping,
      },
    })),

  setRecording: (convId, isRecording) =>
    set((s) => ({
      recordingByConv: {
        ...s.recordingByConv,
        [convId]: isRecording,
      },
    })),

  setPinnedMessage: (convId, messageId) =>
    set((s) => ({
      pinnedMessageByConv: {
        ...s.pinnedMessageByConv,
        [convId]: messageId,
      },
    })),

  setOnlineUsers: (onlineUserIds) => set({ onlineUserIds }),

  togglePinConversation: (convId) =>
    set((s) => ({
      pinnedConvIds: {
        ...s.pinnedConvIds,
        [convId]: !s.pinnedConvIds[convId],
      },
    })),

  toggleMuteConversation: (convId) =>
    set((s) => ({
      mutedConvIds: {
        ...s.mutedConvIds,
        [convId]: !s.mutedConvIds[convId],
      },
    })),

  setPeerKeyChange: (peerId, change) =>
    set((s) => {
      const next = { ...s.keyChangesByPeerId };
      if (!change) {
        delete next[peerId];
      } else {
        next[peerId] = change;
      }
      return { keyChangesByPeerId: next };
    }),

  bumpVerifiedPinsVersion: () =>
    set((s) => ({ verifiedPinsVersion: s.verifiedPinsVersion + 1 })),

  setConversationKey: (convId, key) =>
    set((s) => ({
      conversationKeys: {
        ...s.conversationKeys,
        [convId]: key,
      },
    })),

  setRawGroupKey: (groupId, rawKeyBase64) =>
    set((s) => ({
      rawGroupKeys: {
        ...s.rawGroupKeys,
        [groupId]: rawKeyBase64,
      },
    })),

  setTheme: (theme) => {
    try {
      window.localStorage.setItem('outpost_theme', theme);
    } catch {
      // Ignore storage errors
    }
    document.documentElement.classList.toggle('dark', theme === 'dark');
    set({ theme });
  },

  setWallpaper: (wallpaper) => set({ wallpaper }),

  updatePrivacy: (patch) =>
    set((s) => ({
      privacy: { ...s.privacy, ...patch },
    })),

  setScreenBlurred: (isScreenBlurred, privacyReason = null) =>
    set({ isScreenBlurred, privacyReason }),

  setActiveView: (activeView) => set({ activeView }),

  setActiveCall: (activeCall) => set({ activeCall }),

  updateActiveCall: (patch) =>
    set((s) => ({
      activeCall: s.activeCall ? { ...s.activeCall, ...patch } : null,
    })),

  setSystemState: (systemState) => set({ systemState }),

  pushToast: (title, tone = 'info') =>
    set((s) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      return {
        toasts: [...s.toasts.slice(-3), { id, title, tone }],
      };
    }),

  dismissToast: (id) =>
    set((s) => ({
      toasts: s.toasts.filter((t) => t.id !== id),
    })),

  setPendingRecoveryKit: (pendingRecoveryKit) => set({ pendingRecoveryKit }),

  resetSessionState: () =>
    set({
      user: null,
      privateKeys: null,
      needsKeyUnlock: false,
      pendingRecoveryKit: null,
      conversations: [],
      conversationsLoading: false,
      conversationsLoaded: false,
      conversationsError: null,
      activeConversationId: null,
      messagesByConv: {},
      loadingMessagesByConv: {},
      typingByConv: {},
      keyChangesByPeerId: {},
      conversationKeys: {},
      rawGroupKeys: {},
      activeCall: null,
      activeView: 'chat',
    }),
}));
