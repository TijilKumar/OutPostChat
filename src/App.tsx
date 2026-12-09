import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { AuthScreen } from './components/AuthScreen';

const AdminDashboard = lazy(() =>
  import('./components/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
import { ChatPane } from './components/ChatPane';
import { JoinGroupModal } from './components/GroupModal';
import { PrivacySettingsModal, ProfileModal } from './components/Modals';
import { PrivacyOverlay } from './components/PrivacyOverlay';
import { Sidebar } from './components/Sidebar';
import { VoiceCallModal } from './components/VoiceCallModal';
import { useRealtimeAndCalls } from './hooks/useRealtimeAndCalls';
import {
  showPrivacySafeNotification,
  useScreenPrivacy,
} from './hooks/useScreenPrivacy';
import { apiFetch } from './lib/api';
import { createRecoveryMaterial, downloadOpkeyFile } from './lib/recovery';
import {
  notifyAndroidAppReady,
  syncAndroidSystemBars,
  triggerHaptic,
} from './lib/haptics';
import { verifyOrPinPeerKey } from './lib/keyPinning';
import {
  decryptBatchForConversation,
  ensureLocalPrekeysPublished,
  prefetchRatchetSession,
} from './lib/messageCrypto';
import { registerServiceWorkerAndPush } from './lib/pushClient';
import { isRealtimeConfigured } from './lib/supabaseClient';
import { useAppStore } from './store/useAppStore';
import type {
  AuthSessionUser,
  ChatMessage,
  ConversationSummary,
  EncryptedMessageRecord,
  SystemBannerState,
} from './types';

function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false
  );
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = () => setIsMobile(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

export function App() {
  const isMobile = useIsMobile();
  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const authChecked = useAppStore((s) => s.authChecked);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const activeView = useAppStore((s) => s.activeView);
  const theme = useAppStore((s) => s.theme);
  const systemState = useAppStore((s) => s.systemState);
  const pendingRecoveryKit = useAppStore((s) => s.pendingRecoveryKit);
  const setPendingRecoveryKit = useAppStore((s) => s.setPendingRecoveryKit);

  const setAuthUser = useAppStore((s) => s.setAuthUser);
  const setAuthChecked = useAppStore((s) => s.setAuthChecked);
  const setConversations = useAppStore((s) => s.setConversations);
  const setConversationsLoading = useAppStore((s) => s.setConversationsLoading);
  const setConversationsError = useAppStore((s) => s.setConversationsError);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const setActiveConversationId = useAppStore((s) => s.setActiveConversationId);
  const setMessages = useAppStore((s) => s.setMessages);
  const setConvLoadingMessages = useAppStore((s) => s.setConvLoadingMessages);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const setSystemState = useAppStore((s) => s.setSystemState);
  const updatePrivacy = useAppStore((s) => s.updatePrivacy);
  const seenNotifiedMsgIdsRef = useRef<Set<string>>(new Set());
  const prefetchedConvsRef = useRef<Set<string>>(new Set());

  // Sync Service Worker + Web Push subscription when permission is already granted
  useEffect(() => {
    if (!user || !privateKeys) return;
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      updatePrivacy({ notificationsEnabled: true });
      void registerServiceWorkerAndPush(false);
    }
  }, [user, privateKeys, updatePrivacy]);

  const [profileOpen, setProfileOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [recoveryCopied, setRecoveryCopied] = useState(false);
  const [pendingJoin, setPendingJoin] = useState<{ token: string; rawKey: string | null } | null>(
    () => {
      try {
        const match = /^\/join\/([a-f0-9]{16,64})/i.exec(window.location.pathname);
        if (match) {
          const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
          const payload = { token: match[1], rawKey: hashParams.get('gk') };
          window.sessionStorage.setItem('outpost_pending_join', JSON.stringify(payload));
          window.history.replaceState({}, '', '/');
          return payload;
        }
        const saved = window.sessionStorage.getItem('outpost_pending_join');
        return saved ? (JSON.parse(saved) as { token: string; rawKey: string | null }) : null;
      } catch {
        return null;
      }
    }
  );
  const [sidebarWidth, setSidebarWidth] = useState(340);
  const [isMobileChatOpen, setIsMobileChatOpen] = useState(false);
  const resizingRef = useRef(false);

  useScreenPrivacy();
  const {
    broadcastToConv,
    ensureConversationKey,
    startVoiceCall,
    addPeerToCall,
    acceptIncomingCall,
    endOrDeclineCall,
    toggleMute,
    toggleSpeaker,
    retryAudioPlayback,
    audioBlocked,
    micLevel,
    remoteLevel,
    activeCall,
  } = useRealtimeAndCalls();

  // Sync theme class, mobile status bar theme-color & Android native system bars
  useEffect(() => {
    const isDark = theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    syncAndroidSystemBars(isDark);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', isDark ? '#0B1118' : '#FFFFFF');
    }
  }, [theme]);

  useEffect(() => {
    if (authChecked) {
      notifyAndroidAppReady();
    }
  }, [authChecked]);

  // Handle /admin URL route check (404 for non-blaze)
  useEffect(() => {
    const checkRoute = () => {
      if (window.location.pathname === '/admin') {
        if (user?.username === 'blaze' && user?.role === 'SUPER_ADMIN') {
          setActiveView('admin');
        }
      }
    };
    checkRoute();
    window.addEventListener('popstate', checkRoute);
    return () => window.removeEventListener('popstate', checkRoute);
  }, [user, setActiveView]);

  // Bootstrap system status & existing HttpOnly session in parallel
  useEffect(() => {
    let active = true;
    const init = async () => {
      const [sysRes, meRes] = await Promise.allSettled([
        apiFetch<SystemBannerState>('/api/system/status'),
        apiFetch<{ user: AuthSessionUser }>('/api/auth/me'),
      ]);
      if (!active) return;
      if (sysRes.status === 'fulfilled') {
        setSystemState(sysRes.value);
      }
      if (meRes.status === 'fulfilled') {
        setAuthUser(meRes.value.user);
      } else {
        setAuthUser(null, null);
      }
      setAuthChecked(true);
    };
    void init();
    return () => {
      active = false;
    };
  }, [setAuthUser, setAuthChecked, setSystemState]);

  const decryptRecordsForConv = useCallback(
    async (conv: ConversationSummary, records: EncryptedMessageRecord[]): Promise<ChatMessage[]> => {
      if (!user || !privateKeys || records.length === 0) return records;

      // Reuse already-decrypted messages when ciphertext and edit state haven't changed
      const existingList = useAppStore.getState().messagesByConv[conv.id] ?? [];
      const existingById = new Map(existingList.map((m) => [m.id, m]));
      const toDecrypt: EncryptedMessageRecord[] = [];
      const toDecryptIdxById = new Map<string, number>();
      for (const r of records) {
        const prev = existingById.get(r.id);
        const alreadyHave =
          prev &&
          prev.decrypted &&
          prev.ciphertext === r.ciphertext &&
          Boolean(prev.isEdited) === Boolean(r.isEdited) &&
          (prev.editedAt ?? null) === (r.editedAt ?? null);
        if (!alreadyHave) {
          toDecryptIdxById.set(r.id, toDecrypt.length);
          toDecrypt.push(r);
        }
      }

      if (toDecrypt.length === 0) {
        return records.map((r) => {
          const prev = existingById.get(r.id)!;
          return {
            ...r,
            decrypted: prev.decrypted,
            signatureValid: prev.signatureValid,
            decryptionError: prev.decryptionError,
          };
        });
      }

      let convKey: CryptoKey | null = null;
      try {
        convKey = await ensureConversationKey(conv.id, conv.peer);
      } catch {
        convKey = null;
      }
      if (!convKey) {
        return records.map((r) => ({
          ...r,
          signatureValid: false,
          decryptionError: 'Unable to derive conversation encryption key',
        }));
      }

      const orderedResults = await decryptBatchForConversation({
        user,
        privateKeys,
        conv,
        convKey,
        records: toDecrypt,
      });

      return records.map((r) => {
        const decryptIdx = toDecryptIdxById.get(r.id);
        if (decryptIdx === undefined) {
          const prev = existingById.get(r.id)!;
          return {
            ...r,
            decrypted: prev.decrypted,
            signatureValid: prev.signatureValid,
            decryptionError: prev.decryptionError,
          };
        }

        const result = orderedResults[decryptIdx];
        if (result.status === 'fulfilled') {
          return { ...r, decrypted: result.value.payload, signatureValid: result.value.signatureValid };
        }
        return {
          ...r,
          signatureValid: false,
          decryptionError: 'Unable to verify signature or decrypt ciphertext',
        };
      });
    },
    [user, privateKeys, ensureConversationKey]
  );

  // Load conversations + Official OutPostChat Bot announcements once keys are unlocked
  const seenBotAnnouncementIdsRef = useRef<Set<string>>(new Set());
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);

  const refreshConversations = useCallback(async () => {
    if (!user || !privateKeys) return;
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

    const storeBefore = useAppStore.getState();
    if (!storeBefore.conversationsLoaded) {
      setConversationsLoading(true);
    }
    setConversationsError(null);

    void ensureLocalPrekeysPublished(user.id, privateKeys.signingPrivateKey);

    // Ensure existing logged-in users automatically receive their personal Zero-Knowledge
    // 12-word recovery phrase + .opkey backup via the Official OutPostChat Bot locally.
    const recoveryStorageKey = `outpost_recovery_kit_v1:${user.id}`;
    let localRecoveryKit: {
      phrase: string;
      opkeyContent: string;
      username: string;
      createdAt: string;
    } | null = null;
    try {
      const savedKit = window.localStorage.getItem(recoveryStorageKey);
      if (savedKit) {
        localRecoveryKit = JSON.parse(savedKit);
      }
    } catch {
      // Ignore storage read failure
    }

    if (!user.hasRecoverySetup && !localRecoveryKit) {
      try {
        const mat = await createRecoveryMaterial(user.username, privateKeys);
        await apiFetch('/api/auth/recovery', {
          method: 'POST',
          body: JSON.stringify({
            action: 'setup',
            recoverySrpSalt: mat.recoverySrpSalt,
            recoverySrpVerifier: mat.recoverySrpVerifier,
            recoveryEncryptedKeys: mat.recoveryEncryptedKeys,
            recoveryKeySalt: mat.recoveryKeySalt,
          }),
        });
        localRecoveryKit = {
          phrase: mat.phrase,
          opkeyContent: mat.opkeyContent,
          username: user.username,
          createdAt: mat.createdAt,
        };
        try {
          window.localStorage.setItem(recoveryStorageKey, JSON.stringify(localRecoveryKit));
        } catch {
          // Ignore quota error
        }
        setAuthUser({ ...user, hasRecoverySetup: true });
      } catch {
        // Non-fatal if recovery SQL migration hasn't run yet
      }
    }

    try {
      const [convRes, botRes] = await Promise.all([
        apiFetch<{ conversations: ConversationSummary[] }>('/api/conversations'),
        apiFetch<{
          announcements: Array<{
            id: string;
            text: string;
            createdAt: string;
            isSystemDefault?: boolean;
          }>;
        }>('/api/bot/announcements').catch(() => ({ announcements: [] })),
      ]);

      retryAttemptRef.current = 0;

      // Build Official OutPostChat Bot conversation with /logo.png PFP
      const botMsgs: ChatMessage[] = botRes.announcements.map((a) => ({
        id: a.id,
        conversationId: 'outpostchat-bot',
        senderId: 'outpostchat-bot',
        clientMsgId: a.id,
        ciphertext: '',
        iv: '',
        aad: '',
        signature: '',
        isEdited: false,
        status: 'read',
        reactions: {},
        createdAt: a.createdAt,
        signatureValid: true,
        decrypted: {
          kind: 'text',
          text: a.text,
          sentAt: new Date(a.createdAt).getTime(),
        },
      }));

      if (localRecoveryKit) {
        const recId = `outpost-recovery-${user.id}`;
        botMsgs.push({
          id: recId,
          conversationId: 'outpostchat-bot',
          senderId: 'outpostchat-bot',
          clientMsgId: recId,
          ciphertext: '',
          iv: '',
          aad: '',
          signature: '',
          isEdited: false,
          status: 'delivered',
          reactions: {},
          createdAt: localRecoveryKit.createdAt,
          signatureValid: true,
          decrypted: {
            kind: 'recovery',
            text:
              'Your Personal Zero-Knowledge Recovery Kit\n\nOutPostChat never stores your password or private keys on any server — meaning nobody (not even @blaze or our admins) can reset your password if you forget it.\n\nWrite down this 12-word recovery phrase offline or download your .opkey backup file once. Keep it strictly private: anyone with these 12 words can unlock your vault and set a new password.',
            recoveryKit: localRecoveryKit,
            sentAt: new Date(localRecoveryKit.createdAt).getTime(),
          },
        });
      }

      setMessages('outpostchat-bot', botMsgs);

      let botUnread = 0;
      const isBotOpen = useAppStore.getState().activeConversationId === 'outpostchat-bot';
      for (const a of botRes.announcements) {
        if (!a.isSystemDefault && !seenBotAnnouncementIdsRef.current.has(a.id)) {
          if (!isBotOpen) botUnread += 1;
          if (
            seenBotAnnouncementIdsRef.current.size > 0 &&
            useAppStore.getState().privacy.notificationsEnabled
          ) {
            showPrivacySafeNotification('OutPostChat');
          }
          seenBotAnnouncementIdsRef.current.add(a.id);
        } else if (a.isSystemDefault) {
          seenBotAnnouncementIdsRef.current.add(a.id);
        }
      }

      const lastBotMsg = botMsgs[botMsgs.length - 1] ?? null;
      const botConv: ConversationSummary = {
        id: 'outpostchat-bot',
        isBot: true,
        isPinned: true,
        disappearingSeconds: 0,
        lastMessageAt: lastBotMsg?.createdAt ?? new Date().toISOString(),
        lastMessage: lastBotMsg,
        unreadCount: isBotOpen ? 0 : botUnread,
        peer: {
          id: 'outpostchat-bot',
          username: 'outpostchat',
          displayName: 'OutPostChat',
          bio: 'Official OutPostChat Announcements & Security Alerts',
          avatarUrl: '/logo.png',
          identityPublicKey: '',
          signingPublicKey: '',
          isVerifiedBot: true,
          lastSeenAt: new Date().toISOString(),
        },
      };

      const rawConvs = Array.isArray(convRes.conversations) ? convRes.conversations : [];
      // Render conversation list IMMEDIATELY so UI never appears stuck while decrypting previews
      setConversations([botConv, ...rawConvs]);

      const hydrated = await Promise.all(
        rawConvs.map(async (c) => {
          try {
            if (!c.isGroup && !c.isBot && c.peer.identityPublicKey) {
              const pinRes = await verifyOrPinPeerKey(user.id, c.peer);
              if (pinRes.status === 'changed') {
                useAppStore.getState().setPeerKeyChange(c.peer.id, {
                  previousFingerprint: pinRes.previousFingerprint,
                  newFingerprint: pinRes.newFingerprint,
                  detectedAt: Date.now(),
                });
              } else if (pinRes.status === 'ok') {
                useAppStore.getState().setPeerKeyChange(c.peer.id, null);
              }
            }

            if (!c.lastMessage) return c;
            const [decLast] = await decryptRecordsForConv(c, [c.lastMessage]);
            if (
              decLast &&
              decLast.senderId !== user.id &&
              decLast.status !== 'read' &&
              !seenNotifiedMsgIdsRef.current.has(decLast.id)
            ) {
              seenNotifiedMsgIdsRef.current.add(decLast.id);
              if (useAppStore.getState().privacy.notificationsEnabled) {
                showPrivacySafeNotification(c.peer.displayName);
              }
            }
            return { ...c, lastMessage: decLast ?? c.lastMessage };
          } catch {
            return c;
          }
        })
      );

      for (const hc of hydrated) {
        upsertConversation(hc);
      }

      // Silently prefetch messages for top 3 recent chats so opening them is instant
      const topToPrefetch = hydrated
        .filter((c): c is ConversationSummary => Boolean(c) && !c.isBot && !prefetchedConvsRef.current.has(c.id))
        .slice(0, 3);
      if (topToPrefetch.length > 0) {
        void (async () => {
          for (const conv of topToPrefetch) {
            if (prefetchedConvsRef.current.has(conv.id)) continue;
            prefetchedConvsRef.current.add(conv.id);
            const alreadyLoaded = (useAppStore.getState().messagesByConv[conv.id]?.length ?? 0) > 0;
            if (alreadyLoaded) continue;
            try {
              const res = await apiFetch<{ messages: EncryptedMessageRecord[] }>(
                `/api/messages?conversationId=${encodeURIComponent(conv.id)}`
              );
              const decrypted = await decryptRecordsForConv(conv, res.messages);
              setMessages(conv.id, decrypted);
              if (!conv.isGroup) {
                void prefetchRatchetSession({
                  userId: user.id,
                  identityPrivateKey: privateKeys.identityPrivateKey,
                  convId: conv.id,
                  peerId: conv.peer.id,
                });
              }
            } catch {
              // Ignore prefetch errors
            }
          }
        })();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load chats';
      setConversationsLoading(false);
      setConversationsError(msg);
      const delayMs = Math.min(15_000, 2000 * Math.pow(2, retryAttemptRef.current));
      retryAttemptRef.current += 1;
      retryTimerRef.current = window.setTimeout(() => {
        void refreshConversations();
      }, delayMs);
    }
  }, [
    user,
    privateKeys,
    decryptRecordsForConv,
    setConversations,
    setConversationsLoading,
    setConversationsError,
    upsertConversation,
    setMessages,
  ]);

  useEffect(() => {
    void refreshConversations();
    const onReconnect = () => {
      if (!useAppStore.getState().conversationsLoaded || useAppStore.getState().conversationsError) {
        void refreshConversations();
      }
    };
    window.addEventListener('online', onReconnect);
    return () => {
      window.removeEventListener('online', onReconnect);
      if (retryTimerRef.current) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [refreshConversations]);

  // Load messages for selected conversation
  const loadMessagesForConversation = useCallback(
    async (conv: ConversationSummary) => {
      if (!user || !privateKeys || conv.isBot) return;
      const hasCached = (useAppStore.getState().messagesByConv[conv.id]?.length ?? 0) > 0;
      if (!hasCached) {
        setConvLoadingMessages(conv.id, true);
      }
      try {
        const res = await apiFetch<{ messages: EncryptedMessageRecord[] }>(
          `/api/messages?conversationId=${encodeURIComponent(conv.id)}`
        );
        const decrypted = await decryptRecordsForConv(conv, res.messages);
        setMessages(conv.id, decrypted);
        void prefetchRatchetSession({
          userId: user.id,
          identityPrivateKey: privateKeys.identityPrivateKey,
          convId: conv.id,
          peerId: conv.peer.id,
        });
      } catch {
        setConvLoadingMessages(conv.id, false);
      }
    },
    [user, privateKeys, decryptRecordsForConv, setMessages, setConvLoadingMessages]
  );

  const activeConversation = conversations.find((c) => c.id === activeConversationId) ?? null;

  useEffect(() => {
    if (activeConversation) {
      void loadMessagesForConversation(activeConversation);
    }
  }, [activeConversation?.id, loadMessagesForConversation]);

  // Light fallback sync when Supabase Realtime isn't configured (e.g. local sandbox preview)
  useEffect(() => {
    if (!user || !privateKeys || isRealtimeConfigured()) return;
    const id = window.setInterval(() => {
      void refreshConversations();
      if (activeConversation) {
        void loadMessagesForConversation(activeConversation);
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [user, privateKeys, activeConversation, refreshConversations, loadMessagesForConversation]);

  // Desktop sidebar resize handler
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!resizingRef.current) return;
      setSidebarWidth(Math.min(440, Math.max(270, e.clientX)));
    };
    const onUp = () => {
      resizingRef.current = false;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  if (!authChecked) {
    return (
      <div className="h-screen w-full flex flex-col items-center justify-center bg-[var(--tg-bg)]">
        <img src="/logo.png" alt="OutPostChat" className="w-16 h-16 rounded-2xl animate-pulse mb-3" />
        <div className="text-xs text-[var(--tg-muted)]">Initializing Zero-Knowledge Vault...</div>
      </div>
    );
  }

  // Strictly return 404 on /admin for non-blaze users
  if (
    window.location.pathname === '/admin' &&
    (!user || user.username !== 'blaze' || user.role !== 'SUPER_ADMIN')
  ) {
    return (
      <div className="h-screen w-full flex flex-col items-center justify-center bg-[var(--tg-bg)] text-center p-6">
        <h1 className="text-5xl font-bold mb-2">404</h1>
        <p className="text-sm text-[var(--tg-muted)] mb-5">The requested resource was not found.</p>
        <button
          type="button"
          onClick={() => {
            window.history.replaceState({}, '', '/');
            window.location.reload();
          }}
          className="px-4 py-2 rounded-xl bg-[var(--tg-accent)] text-white text-xs font-semibold cursor-pointer"
        >
          Go to OutPostChat
        </button>
      </div>
    );
  }

  if (!user || !privateKeys) {
    return (
      <>
        <PrivacyOverlay />
        <AuthScreen />
      </>
    );
  }

  if (activeView === 'admin' && user.username === 'blaze' && user.role === 'SUPER_ADMIN') {
    return (
      <>
        <PrivacyOverlay />
        <Suspense
          fallback={
            <div className="h-screen w-full flex items-center justify-center bg-[var(--tg-bg)] text-xs text-[var(--tg-muted)]">
              Loading Command Center...
            </div>
          }
        >
          <AdminDashboard
            onExit={() => {
              setActiveView('chat');
              window.history.pushState({}, '', '/');
            }}
          />
        </Suspense>
      </>
    );
  }

  const handleSelectConversation = (convId: string) => {
    triggerHaptic('selection');
    setActiveConversationId(convId);
    setIsMobileChatOpen(true);
  };

  return (
    <div className="fixed inset-0 w-full flex flex-col bg-[var(--tg-bg)] overflow-hidden">
      <PrivacyOverlay />

      {systemState.broadcastBanner && (
        <div className="px-4 py-1.5 bg-[var(--tg-accent)] text-white text-xs font-medium text-center shrink-0">
          {systemState.broadcastBanner}
        </div>
      )}

      {isMobile ? (
        /* Mobile Single-Pane Slide Layout (pure compositor-thread CSS translate3d + parallax) */
        <div className="relative flex-1 h-full min-h-0 w-full overflow-hidden">
          <div
            style={{
              transform:
                isMobileChatOpen && activeConversation
                  ? 'translate3d(-22%, 0, 0) scale(0.985)'
                  : 'translate3d(0, 0, 0) scale(1)',
              opacity: isMobileChatOpen && activeConversation ? 0.52 : 1,
            }}
            className="tg-mobile-pane absolute inset-0 w-full h-full flex flex-col overflow-hidden"
          >
            <Sidebar
              onOpenProfile={() => setProfileOpen(true)}
              onOpenPrivacy={() => setPrivacyOpen(true)}
              onSelectConversation={handleSelectConversation}
              onStartDirectCall={startVoiceCall}
              onRefreshConversations={() => void refreshConversations()}
            />
          </div>

          <div
            style={{
              transform:
                isMobileChatOpen && activeConversation
                  ? 'translate3d(0, 0, 0)'
                  : 'translate3d(100%, 0, 0)',
            }}
            aria-hidden={!(isMobileChatOpen && activeConversation)}
            className={`tg-mobile-pane absolute inset-0 w-full h-full flex flex-col overflow-hidden bg-[var(--tg-bg)] shadow-[-12px_0_32px_rgba(0,0,0,0.45)] ${
              isMobileChatOpen && activeConversation ? 'pointer-events-auto' : 'pointer-events-none'
            }`}
          >
            <ChatPane
              conversation={activeConversation}
              onBackMobile={() => setIsMobileChatOpen(false)}
              onStartCall={startVoiceCall}
              onOpenOwnProfile={() => setProfileOpen(true)}
              broadcastToConv={broadcastToConv as never}
              ensureConversationKey={ensureConversationKey}
            />
          </div>
        </div>
      ) : (
        /* Desktop Resizable Two-Pane Layout */
        <div className="flex flex-1 min-h-0 w-full">
          <div style={{ width: sidebarWidth }} className="shrink-0 h-full">
            <Sidebar
              onOpenProfile={() => setProfileOpen(true)}
              onOpenPrivacy={() => setPrivacyOpen(true)}
              onSelectConversation={handleSelectConversation}
              onStartDirectCall={startVoiceCall}
              onRefreshConversations={() => void refreshConversations()}
            />
          </div>

          {/* Drag Resize Handle */}
          <div
            onMouseDown={() => {
              resizingRef.current = true;
            }}
            className="w-[3px] -ml-[1.5px] z-10 cursor-col-resize hover:bg-[var(--tg-accent)]/60 transition-colors shrink-0"
            title="Drag to resize sidebar"
          />

          <main className="flex-1 min-w-0 h-full">
            <ChatPane
              conversation={activeConversation}
              onBackMobile={() => setIsMobileChatOpen(false)}
              onStartCall={startVoiceCall}
              onOpenOwnProfile={() => setProfileOpen(true)}
              broadcastToConv={broadcastToConv as never}
              ensureConversationKey={ensureConversationKey}
            />
          </main>
        </div>
      )}

      {/* Modals & Encrypted Voice Call UI */}
      {pendingRecoveryKit && (
        <div className="fixed inset-0 z-[95] bg-black/80 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-[28px] bg-[var(--tg-sidebar)] border border-amber-500/35 shadow-2xl p-6 space-y-4">
            <div className="text-center space-y-1.5">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 text-amber-400 flex items-center justify-center mx-auto font-bold text-lg">
                🔐
              </div>
              <h2 className="text-lg font-bold">Save Your One-Time Recovery Kit</h2>
              <p className="text-xs text-[var(--tg-muted)] leading-relaxed">
                OutPostChat is 100% Zero-Knowledge. If you forget your password,{' '}
                <strong className="text-[var(--tg-text)]">this 12-word phrase or .opkey file</strong>{' '}
                is the ONLY way to recover your account and encryption keys.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-2 p-3 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)]">
              {pendingRecoveryKit.phrase.split(' ').map((word, idx) => (
                <div
                  key={idx}
                  className="px-2 py-1.5 rounded-lg bg-[var(--tg-sidebar)] border border-[var(--tg-border)] text-xs font-mono flex items-center gap-1.5"
                >
                  <span className="text-[10px] text-[var(--tg-muted)] select-none">{idx + 1}.</span>
                  <span className="font-semibold text-[var(--tg-text)]">{word}</span>
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(pendingRecoveryKit.phrase);
                  setRecoveryCopied(true);
                  window.setTimeout(() => setRecoveryCopied(false), 2000);
                }}
                className="flex-1 py-2.5 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] border border-[var(--tg-border)] text-xs font-semibold cursor-pointer"
              >
                {recoveryCopied ? 'Copied!' : 'Copy 12 Words'}
              </button>
              <button
                type="button"
                onClick={() => {
                  downloadOpkeyFile(pendingRecoveryKit.username, pendingRecoveryKit.opkeyContent);
                  setRecoveryConfirmed(true);
                }}
                className="flex-1 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer"
              >
                Download .opkey
              </button>
            </div>

            <label className="flex items-start gap-2.5 text-xs text-[var(--tg-muted)] cursor-pointer select-none pt-1">
              <input
                type="checkbox"
                checked={recoveryConfirmed}
                onChange={(e) => setRecoveryConfirmed(e.target.checked)}
                className="mt-0.5 accent-[var(--tg-accent)] cursor-pointer"
              />
              <span>
                I have downloaded my <span className="font-mono">.opkey</span> file or safely saved these 12 words offline.
              </span>
            </label>

            <button
              type="button"
              disabled={!recoveryConfirmed}
              onClick={() => {
                setPendingRecoveryKit(null);
                setRecoveryConfirmed(false);
              }}
              className="w-full py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] disabled:opacity-45 text-white text-xs font-bold cursor-pointer transition"
            >
              Continue to Encrypted Chats
            </button>
          </div>
        </div>
      )}
      {profileOpen && <ProfileModal onClose={() => setProfileOpen(false)} />}
      {privacyOpen && <PrivacySettingsModal onClose={() => setPrivacyOpen(false)} />}
      {pendingJoin && (
        <JoinGroupModal
          token={pendingJoin.token}
          rawKey={pendingJoin.rawKey}
          onJoined={(conv) => {
            try {
              window.sessionStorage.removeItem('outpost_pending_join');
            } catch {
              // Ignore
            }
            setPendingJoin(null);
            setActiveConversationId(conv.id);
            setIsMobileChatOpen(true);
          }}
          onClose={() => {
            try {
              window.sessionStorage.removeItem('outpost_pending_join');
            } catch {
              // Ignore
            }
            setPendingJoin(null);
          }}
        />
      )}
      <VoiceCallModal
        call={activeCall}
        audioBlocked={audioBlocked}
        micLevel={micLevel}
        remoteLevel={remoteLevel}
        onRetryAudio={retryAudioPlayback}
        onAccept={acceptIncomingCall}
        onEndOrDecline={endOrDeclineCall}
        onToggleMute={toggleMute}
        onToggleSpeaker={toggleSpeaker}
        onAddPeer={addPeerToCall}
      />
    </div>
  );
}

export default App;
