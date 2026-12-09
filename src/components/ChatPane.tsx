import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeft,
  BadgeCheck,
  Ban,
  BarChart2,
  BellOff,
  CalendarClock,
  ChevronDown,
  Clock,
  Download,
  FileText,
  Flame,
  Forward,
  Image as ImageIcon,
  Mic,
  MoreVertical,
  PanelRight,
  Paperclip,
  Phone,
  Pin,
  Plus,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smile,
  Square,
  Trash2,
  Type,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  encryptMediaBytes,
} from '../lib/crypto';
import { triggerHaptic } from '../lib/haptics';
import { isPeerKeyVerifiedLocally } from '../lib/keyPinning';
import { encryptForConversation } from '../lib/messageCrypto';
import { formatPreviewText } from '../lib/preview';
import { QUICK_EMOJIS } from '../lib/stickers';
import { useAppStore } from '../store/useAppStore';
import type {
  ChatMessage,
  ConversationSummary,
  DecryptedMessagePayload,
  EncryptedMessageRecord,
  MessageKind,
  PublicUser,
} from '../types';
import { AppDownloadLinks } from './AppDownloadLinks';
import { Avatar } from './Avatar';
import { EditGroupModal } from './GroupModal';
import { MediaEditorModal } from './MediaEditorModal';
import { MessageBubble } from './MessageBubble';
import { SafetyNumberModal } from './Modals';
import { PeerInfoBody, PeerProfileModal } from './PeerProfileModal';
import { VerifiedBadge } from './VerifiedBadge';

interface TenorItem {
  id: string;
  title: string;
  previewUrl: string;
  mediaUrl: string;
  width: number;
  height: number;
  kind: 'gif' | 'sticker';
}

interface ChatPaneProps {
  conversation: ConversationSummary | null;
  onBackMobile: () => void;
  onStartCall: (convId: string, peer: PublicUser) => void;
  onOpenOwnProfile?: () => void;
  broadcastToConv: (convId: string, payload: never) => void;
  ensureConversationKey: (convId: string, peer: PublicUser) => Promise<CryptoKey | null>;
}

function dateLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yest = new Date(today);
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

const EMPTY_MESSAGES: ChatMessage[] = [];

export const ChatPane: React.FC<ChatPaneProps> = ({
  conversation,
  onBackMobile,
  onStartCall,
  onOpenOwnProfile,
  broadcastToConv,
  ensureConversationKey,
}) => {
  const convId = conversation?.id ?? null;
  const peerId = conversation?.peer.id ?? null;

  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const rawMessages = useAppStore((s) => (convId ? s.messagesByConv[convId] : undefined)) ?? EMPTY_MESSAGES;
  const isLoadingMessages = useAppStore((s) =>
    convId ? Boolean(s.loadingMessagesByConv[convId]) : false
  );
  const isPeerTyping = useAppStore((s) => (convId ? Boolean(s.typingByConv[convId]) : false));
  const isPeerRecording = useAppStore((s) => (convId ? Boolean(s.recordingByConv[convId]) : false));
  const pinnedMsgId = useAppStore((s) => (convId ? s.pinnedMessageByConv[convId] ?? null : null));
  const isPeerOnline = useAppStore((s) => (peerId ? Boolean(s.onlineUserIds[peerId]) : false));
  const peerKeyChange = useAppStore((s) => (peerId ? s.keyChangesByPeerId[peerId] : undefined));
  const verifiedPinsVersion = useAppStore((s) => s.verifiedPinsVersion);
  const wallpaper = useAppStore((s) => s.wallpaper);
  const privacy = useAppStore((s) => s.privacy);
  const appendOrUpdateMessage = useAppStore((s) => s.appendOrUpdateMessage);
  const removeMessage = useAppStore((s) => s.removeMessage);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const setActiveConversationId = useAppStore((s) => s.setActiveConversationId);
  const setPinnedMessage = useAppStore((s) => s.setPinnedMessage);
  const pushToast = useAppStore((s) => s.pushToast);

  const [text, setText] = useState('');
  const [viewOnce, setViewOnce] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [forwardMsgs, setForwardMsgs] = useState<ChatMessage[] | null>(null);
  const [selectedMsgIds, setSelectedMsgIds] = useState<string[]>([]);
  const [pendingEditorFile, setPendingEditorFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [pollModalOpen, setPollModalOpen] = useState(false);
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>(['', '']);
  const [pollAnonymous, setPollAnonymous] = useState(true);
  const [pollMultiple, setPollMultiple] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'emoji' | 'stickers' | 'gifs' | null>(null);
  const [tenorQuery, setTenorQuery] = useState('');
  const [tenorItems, setTenorItems] = useState<TenorItem[]>([]);
  const [tenorLoading, setTenorLoading] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [inChatQuery, setInChatQuery] = useState('');
  const [safetyModalOpen, setSafetyModalOpen] = useState(false);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [desktopInfoOpen, setDesktopInfoOpen] = useState(false);
  const [mobileInfoOpen, setMobileInfoOpen] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; title: string } | null>(null);
  const [uploading, setUploading] = useState(false);

  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [scheduleInput, setScheduleInput] = useState('');
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number } | null>(null);
  const [mentionQuery, setMentionQuery] = useState<{
    query: string;
    startIdx: number;
    endIdx: number;
  } | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const sendHoldTimerRef = useRef<number | null>(null);
  const sendLongPressedRef = useRef(false);

  const [recording, setRecording] = useState(false);
  const [recSec, setRecSec] = useState(0);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const recChunksRef = useRef<Blob[]>([]);
  const recTimerRef = useRef<number | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const lastTypingSentRef = useRef<number>(0);
  const markingReadIdsRef = useRef<Set<string>>(new Set());
  const lastScrolledConvRef = useRef<string | null>(null);
  const prevMsgCountRef = useRef<number>(0);
  const viewOnceScheduledRef = useRef<Set<string>>(new Set());
  const edgeSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const showScrollDownRef = useRef(false);
  const scrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    setSelectedMsgIds([]);
    setReplyTo(null);
    setEditingMsg(null);
    setSendMenuOpen(false);
    setScheduleModalOpen(false);
    setFormatMenuOpen(false);
    setSelectionRange(null);
    setMentionQuery(null);
    setMentionActiveIdx(0);
  }, [convId]);

  const pinnedMessage = pinnedMsgId
    ? rawMessages.find((m) => m.id === pinnedMsgId) ?? null
    : null;

  const visibleMessages = useMemo(() => {
    const q = inChatQuery.trim().toLowerCase();
    if (!q) return rawMessages;
    return rawMessages.filter((m) =>
      (m.decrypted?.text ?? m.decrypted?.media?.fileName ?? '').toLowerCase().includes(q)
    );
  }, [rawMessages, inChatQuery]);

  // Fetch Tenor GIFs / Stickers via privacy-safe server proxy
  useEffect(() => {
    if (drawerTab !== 'gifs' && drawerTab !== 'stickers') return;
    const kind = drawerTab === 'stickers' ? 'sticker' : 'gif';
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setTenorLoading(true);
      try {
        const res = await apiFetch<{ configured: boolean; items: TenorItem[] }>(
          `/api/media/tenor?kind=${kind}&q=${encodeURIComponent(tenorQuery.trim())}`
        );
        if (!cancelled) {
          setTenorItems(res.items ?? []);
        }
      } catch {
        if (!cancelled) setTenorItems([]);
      } finally {
        if (!cancelled) setTenorLoading(false);
      }
    }, 240);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [drawerTab, tenorQuery]);

  useEffect(() => {
    const convId = conversation?.id ?? null;
    if (!convId) {
      lastScrolledConvRef.current = null;
      prevMsgCountRef.current = 0;
      return;
    }

    const container = scrollContainerRef.current;
    const switchedConv = lastScrolledConvRef.current !== convId;
    const prevCount = prevMsgCountRef.current;
    const newCount = rawMessages.length;

    if (switchedConv) {
      lastScrolledConvRef.current = convId;
      prevMsgCountRef.current = newCount;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
      return;
    }

    prevMsgCountRef.current = newCount;
    if (newCount > prevCount && container) {
      const dist = container.scrollHeight - container.scrollTop - container.clientHeight;
      const lastMsg = rawMessages[newCount - 1];
      const isOwnNew = lastMsg?.senderId === user?.id;
      if (isOwnNew || dist < 240) {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
      }
    }
  }, [conversation?.id, rawMessages.length, user?.id, rawMessages]);

  // Mark unread peer messages as read + schedule View-Once burn (10s after read)
  useEffect(() => {
    if (!conversation || !user || conversation.isBot) return;
    if (!conversation.isGroup) {
      const unread = rawMessages.filter((m) => m.senderId !== user.id && m.status !== 'read');
      for (const m of unread) {
        if (markingReadIdsRef.current.has(m.id)) continue;
        markingReadIdsRef.current.add(m.id);
        void apiFetch(`/api/messages/${m.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ action: 'status', status: 'read' }),
        })
          .then(() => {
            appendOrUpdateMessage(conversation.id, { ...m, status: 'read' });
            broadcastToConv(conversation.id, {
              event: 'msg:status',
              messageId: m.id,
              status: 'read',
            } as never);
          })
          .catch(() => {
            markingReadIdsRef.current.delete(m.id);
          });
      }
    }

    for (const m of rawMessages) {
      if (
        m.senderId !== user.id &&
        m.decrypted?.viewOnce &&
        !viewOnceScheduledRef.current.has(m.id)
      ) {
        viewOnceScheduledRef.current.add(m.id);
        window.setTimeout(() => {
          void apiFetch(`/api/messages/${m.id}?mode=me`, { method: 'DELETE' }).catch(() => {});
          removeMessage(conversation.id, m.id);
        }, 10_000);
      }
    }
  }, [conversation, rawMessages, user, appendOrUpdateMessage, removeMessage, broadcastToConv]);

  useEffect(() => {
    if (!conversation) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      const list = useAppStore.getState().messagesByConv[conversation.id] ?? [];
      for (const m of list) {
        if (m.expiresAt && new Date(m.expiresAt).getTime() <= now) {
          removeMessage(conversation.id, m.id);
        }
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [conversation, removeMessage]);

  const sendToTargetConv = async (
    targetConv: ConversationSummary,
    payload: DecryptedMessagePayload,
    options?: { silent?: boolean; scheduledFor?: string }
  ) => {
    if (!user || !privateKeys) return;
    const finalPayload: DecryptedMessagePayload = options?.silent
      ? { ...payload, silent: true }
      : payload;
    const clientMsgId = crypto.randomUUID();
    const optimistic: ChatMessage = {
      id: clientMsgId,
      conversationId: targetConv.id,
      senderId: user.id,
      clientMsgId,
      ciphertext: '',
      iv: '',
      aad: '',
      signature: '',
      mediaStoragePath: finalPayload.media?.storagePath ?? null,
      mediaSizeBytes: finalPayload.media?.sizeBytes ?? 0,
      isEdited: false,
      isSilent: Boolean(options?.silent),
      scheduledFor: options?.scheduledFor ?? null,
      status: 'sending',
      reactions: {},
      createdAt: new Date().toISOString(),
      decrypted: finalPayload,
      signatureValid: true,
    };
    appendOrUpdateMessage(targetConv.id, optimistic);

    try {
      const convKey = await ensureConversationKey(targetConv.id, targetConv.peer);
      if (!convKey) {
        removeMessage(targetConv.id, clientMsgId);
        return;
      }

      const env = await encryptForConversation({
        user,
        privateKeys,
        conv: targetConv,
        convKey,
        clientMsgId,
        payload: finalPayload,
      });

      const res = await apiFetch<{ message: EncryptedMessageRecord }>('/api/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: targetConv.id,
          clientMsgId,
          ciphertext: env.ciphertext,
          iv: env.iv,
          aad: env.aad,
          signature: env.signature,
          mediaStoragePath: finalPayload.media?.storagePath ?? null,
          mediaSizeBytes: finalPayload.media?.sizeBytes ?? 0,
          ...(options?.silent ? { silent: true } : {}),
          ...(options?.scheduledFor ? { scheduledFor: options.scheduledFor } : {}),
        }),
      });
      const saved: ChatMessage = {
        ...res.message,
        decrypted: finalPayload,
        signatureValid: true,
      };
      appendOrUpdateMessage(targetConv.id, saved);
      const isFutureScheduled =
        Boolean(res.message.scheduledFor) &&
        new Date(res.message.scheduledFor as string).getTime() > Date.now();
      if (!isFutureScheduled) {
        broadcastToConv(targetConv.id, {
          event: 'msg:new',
          record: res.message,
        } as never);
      }
      if (isFutureScheduled) {
        pushToast('Message scheduled cleanly');
      } else if (options?.silent) {
        pushToast('Sent without sound');
      }
    } catch (err) {
      removeMessage(targetConv.id, clientMsgId);
      throw err;
    }
  };

  const sendEncryptedPayload = async (
    payload: DecryptedMessagePayload,
    options?: { silent?: boolean; scheduledFor?: string }
  ) => {
    if (!conversation || !user || !privateKeys) return;

    if (replyTo?.decrypted) {
      const rawSnippet =
        replyTo.decrypted.text ??
        replyTo.decrypted.media?.fileName ??
        `[${replyTo.decrypted.kind}]`;
      const snippet = formatPreviewText(rawSnippet);
      payload.replyToId = replyTo.id;
      payload.replyPreview = {
        senderUsername:
          replyTo.senderId === user.id ? user.username : conversation.peer.username,
        snippet: snippet.slice(0, 80),
      };
    }

    if (viewOnce) {
      payload.viewOnce = true;
      setViewOnce(false);
    }

    setReplyTo(null);
    try {
      await sendToTargetConv(conversation, payload, options);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Message send failed', 'danger');
    }
  };

  const handleDispatchScheduled = async (msg: ChatMessage) => {
    if (!conversation) return;
    try {
      const res = await apiFetch<{ ok: boolean; message: EncryptedMessageRecord }>(
        `/api/messages/${msg.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ action: 'send_now' }),
        }
      );
      appendOrUpdateMessage(conversation.id, {
        ...msg,
        ...res.message,
        scheduledFor: null,
        decrypted: msg.decrypted,
        signatureValid: msg.signatureValid,
      });
      broadcastToConv(conversation.id, {
        event: 'msg:new',
        record: res.message,
      } as never);
      pushToast('Scheduled message sent now');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not send now', 'danger');
    }
  };

  const handleSendText = async (
    e?: React.FormEvent,
    options?: { silent?: boolean; scheduledFor?: string }
  ) => {
    e?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || !conversation || !user || !privateKeys) return;

    if (editingMsg) {
      const convKey = await ensureConversationKey(conversation.id, conversation.peer);
      if (!convKey) return;
      const updatedPayload: DecryptedMessagePayload = {
        ...(editingMsg.decrypted ?? { kind: 'text', sentAt: Date.now() }),
        text: trimmed,
      };
      const env = await encryptForConversation({
        user,
        privateKeys,
        conv: conversation,
        convKey,
        clientMsgId: editingMsg.clientMsgId,
        payload: updatedPayload,
      });
      const res = await apiFetch<{ ok: boolean; editedAt: string }>(
        `/api/messages/${editingMsg.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: 'edit',
            ciphertext: env.ciphertext,
            iv: env.iv,
            signature: env.signature,
          }),
        }
      );
      appendOrUpdateMessage(conversation.id, {
        ...editingMsg,
        ciphertext: env.ciphertext,
        iv: env.iv,
        signature: env.signature,
        isEdited: true,
        editedAt: res.editedAt,
        decrypted: updatedPayload,
      });
      broadcastToConv(conversation.id, {
        event: 'msg:edit',
        messageId: editingMsg.id,
        ciphertext: env.ciphertext,
        iv: env.iv,
        signature: env.signature,
        editedAt: res.editedAt,
      } as never);
      setEditingMsg(null);
      setText('');
      return;
    }

    setText('');
    setSendMenuOpen(false);
    setFormatMenuOpen(false);
    setMentionQuery(null);
    setSelectionRange(null);
    if (composerInputRef.current) {
      composerInputRef.current.style.height = 'auto';
    }
    triggerHaptic('selection');
    broadcastToConv(conversation.id, {
      event: 'typing',
      senderId: user.id,
      isTyping: false,
    } as never);
    await sendEncryptedPayload(
      {
        kind: 'text',
        text: trimmed,
        sentAt: Date.now(),
      },
      options
    );
  };

  const mentionCandidates = useMemo(() => {
    if (!conversation?.isGroup || !mentionQuery) return [];
    const q = mentionQuery.query.trim().toLowerCase();
    return (conversation.members ?? [])
      .filter((m) => m.id !== user?.id)
      .filter(
        (m) =>
          !q ||
          m.username.toLowerCase().includes(q) ||
          m.displayName.toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [conversation?.isGroup, conversation?.members, mentionQuery, user?.id]);

  const syncMentionFromInput = (val: string, cursorPos: number | null) => {
    if (!conversation?.isGroup || cursorPos === null) {
      setMentionQuery(null);
      return;
    }
    const beforeCursor = val.slice(0, cursorPos);
    const match = beforeCursor.match(/(?:^|\s)@([a-z0-9_]*)$/i);
    if (match) {
      const startIdx = cursorPos - match[1].length - 1;
      setMentionQuery({ query: match[1], startIdx, endIdx: cursorPos });
      setMentionActiveIdx(0);
    } else {
      setMentionQuery(null);
    }
  };

  const insertMention = (member: PublicUser) => {
    if (!mentionQuery) return;
    const prefix = text.slice(0, mentionQuery.startIdx);
    const suffix = text.slice(mentionQuery.endIdx);
    const token = `@${member.username} `;
    const nextText = `${prefix}${token}${suffix}`;
    handleTypingChange(nextText);
    setMentionQuery(null);
    setMentionActiveIdx(0);
    const nextCursor = prefix.length + token.length;
    window.setTimeout(() => {
      const el = composerInputRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    }, 10);
  };

  const syncComposerSelection = () => {
    const el = composerInputRef.current;
    if (!el) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end > start && text.slice(start, end).trim().length > 0) {
      setSelectionRange({ start, end });
      setFormatMenuOpen(true);
    } else {
      setSelectionRange(null);
    }
  };

  const applyComposerFormat = (mode: 'spoiler' | 'bold' | 'italic' | 'mono' | 'code') => {
    const el = composerInputRef.current;
    const start = selectionRange?.start ?? el?.selectionStart ?? text.length;
    const end = selectionRange?.end ?? el?.selectionEnd ?? text.length;
    const selected = text.slice(start, end);
    const wrapToken = selected.length > 0 ? selected : mode;
    let formatted = wrapToken;
    if (mode === 'spoiler') formatted = `||${wrapToken}||`;
    else if (mode === 'bold') formatted = `**${wrapToken}**`;
    else if (mode === 'italic') formatted = `*${wrapToken}*`;
    else if (mode === 'mono') formatted = `\`${wrapToken}\``;
    else if (mode === 'code') formatted = `\`\`\`\n${wrapToken}\n\`\`\``;

    const nextText = `${text.slice(0, start)}${formatted}${text.slice(end)}`;
    handleTypingChange(nextText);
    setFormatMenuOpen(false);
    setSelectionRange(null);
    triggerHaptic('selection');
    window.setTimeout(() => {
      const target = composerInputRef.current;
      if (target) {
        target.focus();
        const cursor = start + formatted.length;
        target.setSelectionRange(cursor, cursor);
      }
    }, 15);
  };

  const toLocalDateTimeInput = (ms: number) => {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const openScheduleModal = () => {
    setSendMenuOpen(false);
    setScheduleInput(toLocalDateTimeInput(Date.now() + 15 * 60 * 1000));
    setScheduleModalOpen(true);
  };

  const handleConfirmSchedule = (isoOverride?: string) => {
    const targetDate = isoOverride ? new Date(isoOverride) : new Date(scheduleInput);
    const ms = targetDate.getTime();
    if (!Number.isFinite(ms) || ms <= Date.now() + 15_000) {
      pushToast('Pick a future time at least 15 seconds ahead', 'danger');
      return;
    }
    if (ms > Date.now() + 7 * 24 * 60 * 60 * 1000) {
      pushToast('Cannot schedule more than 7 days ahead', 'danger');
      return;
    }
    setScheduleModalOpen(false);
    void handleSendText(undefined, { scheduledFor: targetDate.toISOString() });
  };

  const handleTypingChange = (val: string) => {
    setText(val);
    if (!conversation || !user) return;
    const now = Date.now();
    if (val.length === 0) {
      lastTypingSentRef.current = 0;
      broadcastToConv(conversation.id, {
        event: 'typing',
        senderId: user.id,
        isTyping: false,
      } as never);
    } else if (now - lastTypingSentRef.current >= 1500) {
      lastTypingSentRef.current = now;
      broadcastToConv(conversation.id, {
        event: 'typing',
        senderId: user.id,
        isTyping: true,
      } as never);
    }
    if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = window.setTimeout(() => {
      lastTypingSentRef.current = 0;
      broadcastToConv(conversation.id, {
        event: 'typing',
        senderId: user.id,
        isTyping: false,
      } as never);
    }, 2000);
  };

  const uploadAndSendFile = async (
    file: File | Blob,
    kind: MessageKind,
    fileName: string,
    mimeType: string,
    extra?: {
      durationSec?: number;
      width?: number;
      height?: number;
      caption?: string;
      viewOnce?: boolean;
    }
  ) => {
    if (!conversation) return;
    setUploading(true);
    try {
      const plainBytes = new Uint8Array(await file.arrayBuffer());
      const enc = await encryptMediaBytes(plainBytes);
      const { storagePath, signedUrl } = await apiFetch<{
        storagePath: string;
        signedUrl: string;
      }>('/api/media/upload-url', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: conversation.id,
          sizeBytes: enc.encryptedBytes.byteLength,
        }),
      });

      if (signedUrl.startsWith('/api/media/sandbox-blob')) {
        const bin = Array.from(enc.encryptedBytes, (b) => String.fromCharCode(b)).join('');
        await apiFetch(signedUrl, {
          method: 'PUT',
          body: JSON.stringify({ data: btoa(bin) }),
        });
      } else {
        const putRes = await fetch(signedUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: new Blob([new Uint8Array(enc.encryptedBytes)]),
        });
        if (!putRes.ok) throw new Error('Encrypted blob upload failed');
      }

      const { caption, viewOnce: overrideViewOnce, ...mediaDims } = extra ?? {};
      await sendEncryptedPayload({
        kind,
        text: caption || undefined,
        viewOnce: overrideViewOnce || undefined,
        sentAt: Date.now(),
        media: {
          storagePath,
          fileKeyBase64: enc.fileKeyBase64,
          fileIvBase64: enc.fileIvBase64,
          fileName,
          mimeType,
          sizeBytes: enc.encryptedBytes.byteLength,
          sha256: enc.sha256,
          ...mediaDims,
        },
      });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Media encryption/upload failed', 'danger');
    } finally {
      setUploading(false);
    }
  };

  const handlePickedFile = async (file: File) => {
    if (file.type.startsWith('image/')) {
      setPendingEditorFile(file);
    } else if (file.type.startsWith('video/')) {
      await uploadAndSendFile(file, 'video', file.name, file.type);
    } else {
      await uploadAndSendFile(file, 'file', file.name, file.type || 'application/octet-stream');
    }
  };

  const handlePhotoVideoPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setAttachOpen(false);
    if (!file) return;
    await handlePickedFile(file);
  };

  const handlePasteMedia = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          setPendingEditorFile(file);
          return;
        }
      }
    }
  };

  const handleDocPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    setAttachOpen(false);
    if (!file) return;
    await uploadAndSendFile(file, 'file', file.name, file.type || 'application/octet-stream');
  };

  const startVoiceRecording = async () => {
    if (!conversation || !user) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const chosenMime =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) ?? ''
          : '';
      const mr = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      recChunksRef.current = [];
      mr.ondataavailable = (ev) => {
        if (ev.data.size > 0) recChunksRef.current.push(ev.data);
      };
      mr.start(250);
      mediaRecRef.current = mr;
      setRecording(true);
      setRecSec(0);
      broadcastToConv(conversation.id, {
        event: 'recording',
        senderId: user.id,
        isRecording: true,
      } as never);
      recTimerRef.current = window.setInterval(() => setRecSec((s) => s + 1), 1000);
    } catch {
      pushToast('Microphone access required for voice notes', 'danger');
    }
  };

  const stopAndSendVoice = (cancel: boolean) => {
    const mr = mediaRecRef.current;
    if (!mr) return;
    if (recTimerRef.current) window.clearInterval(recTimerRef.current);
    const duration = recSec;
    if (conversation && user) {
      broadcastToConv(conversation.id, {
        event: 'recording',
        senderId: user.id,
        isRecording: false,
      } as never);
    }
    mr.onstop = async () => {
      mr.stream.getTracks().forEach((t) => t.stop());
      setRecording(false);
      setRecSec(0);
      if (!cancel && recChunksRef.current.length > 0) {
        const rawMime = mr.mimeType || 'audio/webm';
        const baseMime = rawMime.split(';')[0].trim() || 'audio/webm';
        const ext = baseMime === 'audio/mp4' ? 'm4a' : baseMime === 'audio/ogg' ? 'ogg' : 'webm';
        const blob = new Blob(recChunksRef.current, { type: rawMime });
        await uploadAndSendFile(blob, 'voice', `voice-${Date.now()}.${ext}`, baseMime, {
          durationSec: Math.max(1, duration),
        });
      }
    };
    if (mr.state === 'recording') {
      try {
        mr.requestData();
      } catch {
        // Ignore if unsupported
      }
      mr.stop();
    }
  };

  const handleDelete = async (msg: ChatMessage, mode: 'me' | 'everyone') => {
    if (!conversation) return;
    try {
      await apiFetch(`/api/messages/${msg.id}?mode=${mode}`, { method: 'DELETE' });
      removeMessage(conversation.id, msg.id);
      if (mode === 'everyone') {
        broadcastToConv(conversation.id, {
          event: 'msg:delete_everyone',
          messageId: msg.id,
        } as never);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Delete failed', 'danger');
    }
  };

  const handleReact = async (msg: ChatMessage, emoji: string) => {
    if (!conversation || !user) return;
    const current = msg.reactions?.[user.id];
    const nextEmoji = current === emoji ? '' : emoji;
    try {
      const res = await apiFetch<{ reactions: Record<string, string> }>(
        `/api/messages/${msg.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ action: 'react', emoji: nextEmoji }),
        }
      );
      appendOrUpdateMessage(conversation.id, { ...msg, reactions: res.reactions });
      broadcastToConv(conversation.id, {
        event: 'msg:react',
        messageId: msg.id,
        reactions: res.reactions,
      } as never);
    } catch {
      // Ignore
    }
  };

  const handleVotePoll = async (msg: ChatMessage, optionIndices: number[]) => {
    if (!conversation) return;
    try {
      const res = await apiFetch<{ reactions: Record<string, string> }>(
        `/api/messages/${msg.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ action: 'vote', optionIndices }),
        }
      );
      appendOrUpdateMessage(conversation.id, { ...msg, reactions: res.reactions });
      broadcastToConv(conversation.id, {
        event: 'msg:react',
        messageId: msg.id,
        reactions: res.reactions,
      } as never);
    } catch {
      pushToast('Could not submit vote', 'danger');
    }
  };

  const handleBulkDelete = async (mode: 'me' | 'everyone') => {
    if (!conversation || selectedMsgIds.length === 0) return;
    const targets = rawMessages.filter((m) => selectedMsgIds.includes(m.id));
    setSelectedMsgIds([]);
    for (const m of targets) {
      await handleDelete(m, mode);
    }
    pushToast(`Deleted ${targets.length} messages`, 'info');
  };

  const handleToggleBlockPeer = async () => {
    if (!conversation || conversation.isBot || conversation.isGroup) return;
    setOptionsOpen(false);
    const nextAction = conversation.isBlockedByMe ? 'unblock' : 'block';
    try {
      await apiFetch('/api/users/block', {
        method: 'POST',
        body: JSON.stringify({ userId: conversation.peer.id, action: nextAction }),
      });
      upsertConversation({ ...conversation, isBlockedByMe: nextAction === 'block' });
      pushToast(
        nextAction === 'block'
          ? `Blocked @${conversation.peer.username}`
          : `Unblocked @${conversation.peer.username}`,
        nextAction === 'block' ? 'warning' : 'success'
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Block update failed', 'danger');
    }
  };

  const handleCreatePoll = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = pollQuestion.trim();
    const opts = pollOptions.map((o) => o.trim()).filter(Boolean);
    if (!q || opts.length < 2) {
      pushToast('Enter a poll question and at least 2 options', 'warning');
      return;
    }
    setPollModalOpen(false);
    setPollQuestion('');
    setPollOptions(['', '']);
    await sendEncryptedPayload({
      kind: 'poll',
      sentAt: Date.now(),
      poll: {
        question: q,
        options: opts.slice(0, 8),
        anonymous: pollAnonymous,
        allowsMultiple: pollMultiple,
      },
    });
  };

  const handlePin = (msg: ChatMessage) => {
    if (!conversation) return;
    const nextId = pinnedMsgId === msg.id ? null : msg.id;
    setPinnedMessage(conversation.id, nextId);
    broadcastToConv(conversation.id, { event: 'pin', messageId: nextId } as never);
    pushToast(nextId ? 'Message pinned in chat' : 'Message unpinned', 'info');
  };

  const jumpToMessage = (messageId: string) => {
    const el = document.getElementById(`msg-${messageId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedId(messageId);
      window.setTimeout(() => setHighlightedId(null), 1600);
    }
  };

  const handleForwardTo = async (targetConv: ConversationSummary) => {
    if (!forwardMsgs || forwardMsgs.length === 0 || !conversation) return;
    const batch = [...forwardMsgs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    setForwardMsgs(null);
    setSelectedMsgIds([]);
    try {
      for (const item of batch) {
        if (!item.decrypted) continue;
        const orig = item.decrypted;
        const forwardedPayload: DecryptedMessagePayload = {
          ...orig,
          replyToId: undefined,
          replyPreview: undefined,
          forwardedFrom:
            item.senderId === user?.id
              ? `@${user?.username}`
              : `@${conversation.peer.username}`,
          sentAt: Date.now(),
        };
        await sendToTargetConv(targetConv, forwardedPayload);
      }
      pushToast(
        batch.length > 1
          ? `Forwarded ${batch.length} messages to @${targetConv.peer.username}`
          : `Forwarded to @${targetConv.peer.username}`,
        'success'
      );
    } catch {
      pushToast('Could not forward message', 'danger');
    }
  };

  const handleOpenMention = async (rawUsername: string) => {
    const target = rawUsername.trim().toLowerCase().replace(/^@/, '');
    if (!/^[a-z0-9_]{3,24}$/.test(target)) return;

    if (user && target === user.username) {
      if (onOpenOwnProfile) {
        onOpenOwnProfile();
      } else {
        pushToast(`Signed in as @${user.username}`, 'info');
      }
      return;
    }

    const convList = useAppStore.getState().conversations;
    if (target === 'outpostchat') {
      const botConv = convList.find((c) => c.isBot || c.peer.username === 'outpostchat');
      if (botConv) {
        setActiveConversationId(botConv.id);
        return;
      }
    }

    const existing = convList.find((c) => !c.isBot && c.peer.username === target);
    if (existing) {
      if (conversation?.id === existing.id) {
        if (window.innerWidth >= 1024) {
          setDesktopInfoOpen(true);
        } else {
          setMobileInfoOpen(true);
        }
      } else {
        setActiveConversationId(existing.id);
      }
      return;
    }

    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ peerUsername: target }),
      });
      upsertConversation(res.conversation);
      setActiveConversationId(res.conversation.id);
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : `User @${target} not found`,
        'danger'
      );
    }
  };

  const setDisappearingTimer = async (seconds: number) => {
    if (!conversation) return;
    setOptionsOpen(false);
    try {
      if (conversation.isGroup) {
        await apiFetch(`/api/groups/${conversation.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ action: 'update_info', disappearingSeconds: seconds }),
        });
      } else {
        await apiFetch(`/api/conversations/${conversation.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ disappearingSeconds: seconds }),
        });
      }
      upsertConversation({ ...conversation, disappearingSeconds: seconds });
      broadcastToConv(conversation.id, {
        event: 'timer:update',
        disappearingSeconds: seconds,
      } as never);
      pushToast(
        seconds === 0
          ? 'Disappearing messages disabled'
          : `Messages auto-destruct after ${seconds >= 3600 ? `${seconds / 3600}h` : `${seconds}s`}`,
        'info'
      );
    } catch {
      pushToast('Failed to update timer', 'danger');
    }
  };

  const isKeyVerifiedOutOfBand = useMemo(
    () =>
      Boolean(
        user &&
          conversation &&
          !conversation.isBot &&
          !conversation.isGroup &&
          !peerKeyChange &&
          isPeerKeyVerifiedLocally(user.id, conversation.peer)
      ),
    [user, conversation, peerKeyChange, verifiedPinsVersion]
  );

  const wallpaperClass = `wallpaper-${wallpaper}`;

  // Elevated Telegram Desktop Empty State (Zero-Knowledge Welcome Card)
  if (!conversation) {
    return (
      <div className={`h-full w-full flex flex-col items-center justify-center p-6 text-center ${wallpaperClass}`}>
        <div className="max-w-sm w-full rounded-[28px] tg-glass border border-[var(--tg-border)] tg-elevated-card px-6 py-7 flex flex-col items-center">
          <div className="relative mb-4">
            <img
              src="/logo.png"
              alt="OutPostChat"
              className="w-16 h-16 rounded-2xl object-cover shadow-lg ring-1 ring-white/15"
            />
            <span className="absolute -bottom-1 -right-1 px-1.5 py-0.5 rounded-full bg-emerald-500 text-white text-[9px] font-bold tracking-wider shadow">
              E2EE
            </span>
          </div>
          <h2 className="text-[17px] font-bold tracking-tight text-[var(--tg-text)]">
            Select a chat to start messaging
          </h2>
          <p className="text-[12.5px] text-[var(--tg-muted)] mt-1.5 leading-relaxed">
            Zero-Knowledge X25519 + AES-256-GCM encryption. Keys never leave your device.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-[var(--tg-muted)]">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--tg-surface)]/85 border border-[var(--tg-border)]">
              <kbd className="font-mono text-[10px] text-[var(--tg-accent)]">Ctrl+K</kbd> Find user
            </span>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--tg-surface)]/85 border border-[var(--tg-border)]">
              <kbd className="font-mono text-[10px] text-[var(--tg-accent)]">Ctrl+V</kbd> Paste image
            </span>
          </div>
          <div className="mt-3 w-full">
            <AppDownloadLinks variant="empty-chat" />
          </div>
        </div>
      </div>
    );
  }

  const handleOpenProfile = () => {
    if (conversation?.isGroup) {
      setGroupModalOpen(true);
      return;
    }
    if (window.innerWidth >= 1024) {
      setDesktopInfoOpen((v) => !v);
    } else {
      setMobileInfoOpen(true);
    }
  };

  const statusNode = (isMobileHeader: boolean) => {
    if (conversation.isBot) {
      return <span>bot</span>;
    }
    if (conversation.isGroup) {
      const count = conversation.memberCount ?? conversation.members?.length ?? 1;
      return (
        <span>
          @{conversation.peer.username} • {count} {count === 1 ? 'member' : 'members'}
        </span>
      );
    }
    if (isPeerRecording) {
      return (
        <span className={isMobileHeader ? 'text-rose-200 font-medium' : 'text-rose-500 dark:text-rose-400 font-medium'}>
          recording audio...
        </span>
      );
    }
    if (isPeerTyping) {
      return (
        <span
          className={`inline-flex items-center gap-1 font-medium ${
            isMobileHeader ? 'text-sky-100 dark:text-[var(--tg-accent)]' : 'text-[var(--tg-accent)]'
          }`}
        >
          <span>typing</span>
          <span className="inline-flex items-center gap-0.5 pt-1">
            <span className="w-1 h-1 rounded-full bg-current tg-dot-1" />
            <span className="w-1 h-1 rounded-full bg-current tg-dot-2" />
            <span className="w-1 h-1 rounded-full bg-current tg-dot-3" />
          </span>
        </span>
      );
    }
    if (isPeerOnline) {
      return (
        <span className={isMobileHeader ? 'text-sky-100 dark:text-[var(--tg-accent)]' : 'text-[var(--tg-accent)]'}>
          online
        </span>
      );
    }
    return <span>@{conversation.peer.username}</span>;
  };

  const emojiDrawerContent = drawerTab ? (
    <>
      <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--tg-border)]">
        <div className="flex gap-1">
          {(['emoji', 'stickers', 'gifs'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setDrawerTab(tab)}
              className={`px-3 py-1.5 rounded-xl text-xs font-semibold capitalize cursor-pointer transition ${
                drawerTab === tab
                  ? 'bg-[var(--tg-accent)] text-white'
                  : 'text-[var(--tg-muted)] hover:bg-[var(--tg-surface)]'
              }`}
            >
              {tab === 'gifs' ? 'GIFs' : tab === 'stickers' ? 'Stickers' : 'Emoji'}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setDrawerTab(null)}
          className="p-1.5 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
        >
          <X className="w-4 h-4 text-[var(--tg-muted)]" />
        </button>
      </div>

      {(drawerTab === 'gifs' || drawerTab === 'stickers') && (
        <div className="px-3 pt-2.5">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[var(--tg-muted)] absolute left-3 top-2.5" />
            <input
              type="text"
              value={tenorQuery}
              onChange={(e) => setTenorQuery(e.target.value)}
              placeholder={`Search ${drawerTab === 'gifs' ? 'GIFs' : 'Stickers'}...`}
              className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[var(--tg-surface)] text-xs focus:outline-none"
            />
          </div>
        </div>
      )}

      <div className="p-3 h-56 overflow-y-auto tg-scroll">
        {drawerTab === 'emoji' && (
          <div className="grid grid-cols-8 gap-1">
            {QUICK_EMOJIS.map((em) => (
              <button
                key={em}
                type="button"
                onClick={() => setText((t) => t + em)}
                className="text-2xl py-1.5 rounded-xl hover:bg-[var(--tg-surface)] active:scale-90 transition cursor-pointer"
              >
                {em}
              </button>
            ))}
          </div>
        )}

        {drawerTab === 'stickers' &&
          (tenorLoading ? (
            <div className="text-[11px] text-center text-[var(--tg-muted)] py-12">
              Loading stickers...
            </div>
          ) : tenorItems.length > 0 ? (
            <div className="grid grid-cols-4 gap-2">
              {tenorItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setDrawerTab(null);
                    void sendEncryptedPayload({
                      kind: 'sticker',
                      stickerUrl: item.mediaUrl,
                      sentAt: Date.now(),
                    });
                  }}
                  className="p-1.5 rounded-xl hover:bg-[var(--tg-surface)] transition flex items-center justify-center cursor-pointer"
                >
                  <img
                    src={item.previewUrl}
                    alt={item.title}
                    className="w-16 h-16 object-contain"
                  />
                </button>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-center text-[var(--tg-muted)] py-12">
              No stickers found{tenorQuery.trim() ? ` for "${tenorQuery.trim()}"` : ''}.
            </div>
          ))}

        {drawerTab === 'gifs' &&
          (tenorLoading ? (
            <div className="text-[11px] text-center text-[var(--tg-muted)] py-12">
              Loading GIFs...
            </div>
          ) : tenorItems.length > 0 ? (
            <div className="grid grid-cols-3 gap-2">
              {tenorItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setDrawerTab(null);
                    void sendEncryptedPayload({
                      kind: 'gif',
                      gifUrl: item.mediaUrl,
                      gifTitle: item.title,
                      sentAt: Date.now(),
                    });
                  }}
                  className="h-24 rounded-xl overflow-hidden bg-black/20 hover:ring-2 hover:ring-[var(--tg-accent)] transition cursor-pointer"
                >
                  <img
                    src={item.previewUrl}
                    alt={item.title}
                    className={`w-full h-full ${
                      item.id.startsWith('noto-') ? 'object-contain p-2' : 'object-cover'
                    }`}
                  />
                </button>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-center text-[var(--tg-muted)] py-12">
              No GIFs found{tenorQuery.trim() ? ` for "${tenorQuery.trim()}"` : ''}.
            </div>
          ))}
      </div>
    </>
  ) : null;

  return (
    <div className="h-full w-full flex overflow-hidden">
      {/* Main Chat Column */}
      <div
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (t.clientX < 28) {
            edgeSwipeRef.current = { x: t.clientX, y: t.clientY };
          }
        }}
        onTouchEnd={(e) => {
          if (!edgeSwipeRef.current) return;
          const t = e.changedTouches[0];
          const dx = t.clientX - edgeSwipeRef.current.x;
          const dy = Math.abs(t.clientY - edgeSwipeRef.current.y);
          edgeSwipeRef.current = null;
          if (dx > 65 && dx > dy * 1.4) {
            onBackMobile();
          }
        }}
        onDragOver={(e) => {
          if (conversation.isBot || conversation.isBlockedByMe || conversation.hasBlockedMe) return;
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            setDragOver(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setDragOver(false);
          }
        }}
        onDrop={(e) => {
          setDragOver(false);
          if (conversation.isBot || conversation.isBlockedByMe || conversation.hasBlockedMe) return;
          const file = e.dataTransfer?.files?.[0];
          if (file) {
            e.preventDefault();
            void handlePickedFile(file);
          }
        }}
        className={`relative flex-1 min-w-0 h-full flex flex-col overflow-hidden no-select-chat ${wallpaperClass}`}
      >
        {dragOver && (
          <div className="absolute inset-0 z-40 bg-black/65 backdrop-blur-md flex items-center justify-center p-6 pointer-events-none">
            <div className="px-8 py-6 rounded-3xl border-2 border-dashed border-[var(--tg-accent)] bg-[var(--tg-sidebar)]/90 text-center shadow-2xl">
              <ImageIcon className="w-10 h-10 text-[var(--tg-accent)] mx-auto mb-2" />
              <div className="text-sm font-bold">Drop photo or file to encrypt &amp; send</div>
              <div className="text-xs text-[var(--tg-muted)] mt-1">
                Photos open with Privacy Blur &amp; EXIF stripping
              </div>
            </div>
          </div>
        )}
        {privacy.showWatermark && user && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-10 overflow-hidden opacity-[0.045] select-none grid grid-cols-3 gap-12 -rotate-12 scale-125"
          >
            {Array.from({ length: 12 }).map((_, i) => (
              <div
                key={i}
                className="text-xs font-mono font-bold whitespace-nowrap flex items-center justify-center"
              >
                @{user.username} • {new Date().toISOString().slice(0, 16)}
              </div>
            ))}
          </div>
        )}

        {/* =================================================================== */}
        {/* CHAT TOP BAR: Selection Bulk Bar OR Frosted Glass Unified Header    */}
        {/* =================================================================== */}
        {selectedMsgIds.length > 0 ? (
          <header className="relative z-20 min-h-[56px] px-3 md:px-4 py-1.5 tg-glass text-[var(--tg-text)] border-b border-[var(--tg-border)] flex items-center justify-between gap-2 shrink-0 pt-safe">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setSelectedMsgIds([])}
                className="p-2 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
                aria-label="Cancel selection"
              >
                <X className="w-5 h-5" />
              </button>
              <span className="text-sm font-bold tabular-nums">
                {selectedMsgIds.length} selected
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  const chosen = rawMessages.filter((m) => selectedMsgIds.includes(m.id));
                  if (chosen.length > 0) setForwardMsgs(chosen);
                }}
                className="px-3 py-1.5 rounded-xl bg-[var(--tg-accent)]/15 hover:bg-[var(--tg-accent)]/25 text-[var(--tg-accent)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Forward className="w-3.5 h-3.5" /> Forward
              </button>
              <button
                type="button"
                onClick={() => void handleBulkDelete('me')}
                className="px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 text-amber-500 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" /> Delete
              </button>
              {rawMessages
                .filter((m) => selectedMsgIds.includes(m.id))
                .every((m) => m.senderId === user?.id) && (
                <button
                  type="button"
                  onClick={() => void handleBulkDelete('everyone')}
                  className="px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" /> For All
                </button>
              )}
            </div>
          </header>
        ) : (
        <header className="relative z-20 min-h-[56px] px-2.5 md:px-4 py-1.5 tg-glass text-[var(--tg-text)] border-b border-[var(--tg-border)] flex items-center justify-between gap-2 shrink-0 pt-safe">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onBackMobile}
              className="md:hidden p-2 -ml-1 rounded-full active:bg-[var(--tg-surface)] text-[var(--tg-text)] cursor-pointer shrink-0"
              aria-label="Back to chats"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>

            <button
              type="button"
              onClick={handleOpenProfile}
              className="flex items-center gap-2.5 min-w-0 text-left hover:opacity-90 transition cursor-pointer"
            >
              <Avatar
                username={conversation.peer.username}
                displayName={conversation.peer.displayName}
                avatarUrl={conversation.peer.avatarUrl}
                size="sm"
                online={conversation.isBot || conversation.isGroup ? false : isPeerOnline}
                ringClass="ring-[var(--tg-header-desktop)]"
              />

              <div className="min-w-0 py-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-[15.5px] font-semibold truncate leading-snug">
                    {conversation.peer.displayName}
                  </span>
                  <VerifiedBadge user={conversation.peer} />
                  {!conversation.isBot && !conversation.isGroup && (
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        setSafetyModalOpen(true);
                      }}
                      title={
                        isKeyVerifiedOutOfBand
                          ? 'Keys verified out-of-band'
                          : 'Unverified first contact — tap to verify Safety Number'
                      }
                      className={`${
                        peerKeyChange
                          ? 'text-rose-400'
                          : isKeyVerifiedOutOfBand
                          ? 'text-emerald-500 dark:text-emerald-400'
                          : 'text-amber-500 dark:text-amber-300'
                      } hover:opacity-80 cursor-pointer shrink-0`}
                    >
                      {isKeyVerifiedOutOfBand ? (
                        <ShieldCheck className="w-4 h-4" />
                      ) : (
                        <ShieldAlert className="w-4 h-4" />
                      )}
                    </span>
                  )}
                </div>
                <div className="text-[12px] text-[var(--tg-muted)] truncate leading-snug">
                  {statusNode(false)}
                  {conversation.disappearingSeconds > 0 && !conversation.isBot && (
                    <span className="ml-2 text-amber-500 dark:text-amber-300 inline-flex items-center gap-0.5">
                      <Clock className="w-2.5 h-2.5" />
                      {conversation.disappearingSeconds >= 3600
                        ? `${conversation.disappearingSeconds / 3600}h`
                        : `${conversation.disappearingSeconds}s`}
                    </span>
                  )}
                </div>
              </div>
            </button>
          </div>

          <div className="flex items-center gap-0.5 relative shrink-0 text-[var(--tg-muted)]">
            {!conversation.isBot && !conversation.isGroup && (
              <button
                type="button"
                onClick={() => onStartCall(conversation.id, conversation.peer)}
                title="Voice Call"
                className="p-2.5 rounded-full hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] hover:text-[var(--tg-text)] transition cursor-pointer"
              >
                <Phone className="w-[18px] h-[18px]" />
              </button>
            )}

            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              title="Search in chat"
              className={`${
                conversation.isBot ? 'inline-flex' : 'hidden sm:inline-flex'
              } p-2.5 rounded-full hover:bg-[var(--tg-surface)] hover:text-[var(--tg-text)] transition cursor-pointer`}
            >
              <Search className="w-[18px] h-[18px]" />
            </button>

            {conversation.isGroup ? (
              <button
                type="button"
                onClick={() => setGroupModalOpen(true)}
                title="Group Settings & Members"
                className="inline-flex p-2.5 rounded-full hover:bg-[var(--tg-surface)] hover:text-[var(--tg-accent)] transition cursor-pointer"
              >
                <Users className="w-[18px] h-[18px]" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setDesktopInfoOpen((v) => !v)}
                title="Toggle User Info Panel"
                className={`hidden lg:inline-flex p-2.5 rounded-full hover:bg-[var(--tg-surface)] transition cursor-pointer ${
                  desktopInfoOpen ? 'text-[var(--tg-accent)] bg-[var(--tg-accent)]/10' : 'hover:text-[var(--tg-text)]'
                }`}
              >
                <PanelRight className="w-[18px] h-[18px]" />
              </button>
            )}

            {!conversation.isBot && (
              <button
                type="button"
                onClick={() => setOptionsOpen((v) => !v)}
                title="Chat options"
                className="p-2.5 rounded-full hover:bg-[var(--tg-surface)] active:bg-[var(--tg-surface)] hover:text-[var(--tg-text)] transition cursor-pointer"
              >
                <MoreVertical className="w-[18px] h-[18px]" />
              </button>
            )}

            {optionsOpen && (
              <div
                onMouseLeave={() => setOptionsOpen(false)}
                className="absolute right-0 top-12 w-56 rounded-2xl bg-[var(--tg-sidebar)] text-[var(--tg-text)] border border-[var(--tg-border)] shadow-2xl p-2 z-30"
              >
                <button
                  type="button"
                  onClick={() => {
                    setOptionsOpen(false);
                    setSearchOpen((v) => !v);
                  }}
                  className="sm:hidden w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" /> Search Messages
                </button>
                <div className="px-2.5 py-1.5 text-[11px] font-semibold text-[var(--tg-muted)]">
                  Disappearing Timer (max 36h)
                </div>
                {[
                  { sec: 0, label: 'Default (36h Auto-Wipe)' },
                  { sec: 30, label: '30 seconds' },
                  { sec: 300, label: '5 minutes' },
                  { sec: 3600, label: '1 hour' },
                  { sec: 86400, label: '24 hours' },
                ].map((opt) => (
                  <button
                    key={opt.sec}
                    type="button"
                    onClick={() => setDisappearingTimer(opt.sec)}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer ${
                      conversation.disappearingSeconds === opt.sec
                        ? 'text-[var(--tg-accent)] font-semibold'
                        : ''
                    }`}
                  >
                    <span>{opt.label}</span>
                    {conversation.disappearingSeconds === opt.sec && <span>✓</span>}
                  </button>
                ))}
                <div className="my-1 border-t border-[var(--tg-border)]" />
                {conversation.isGroup ? (
                  <button
                    type="button"
                    onClick={() => {
                      setOptionsOpen(false);
                      setGroupModalOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
                  >
                    <Users className="w-3.5 h-3.5 text-[var(--tg-accent)]" />
                    Group Info &amp; Members
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setOptionsOpen(false);
                      setSafetyModalOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                    Verify Safety Number
                  </button>
                )}
                {!conversation.isGroup && !conversation.isBot && (
                  <button
                    type="button"
                    onClick={() => void handleToggleBlockPeer()}
                    className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs hover:bg-rose-500/10 cursor-pointer ${
                      conversation.isBlockedByMe ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    <Ban className="w-3.5 h-3.5" />
                    {conversation.isBlockedByMe ? 'Unblock User' : 'Block User'}
                  </button>
                )}
              </div>
            )}
          </div>
        </header>
        )}

        {/* Public Key Change Security Warning */}
        {!conversation.isBot && !conversation.isGroup && peerKeyChange && (
          <div className="relative z-20 px-3 sm:px-4 py-2 bg-rose-950/90 border-b border-rose-500/35 flex items-center justify-between gap-2.5 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
              <span className="text-[11.5px] text-rose-100 leading-snug truncate">
                Security notice: <strong>@{conversation.peer.username}</strong>&apos;s encryption keys changed!
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSafetyModalOpen(true)}
              className="px-2.5 py-1 rounded-lg bg-rose-500 hover:bg-rose-400 text-white text-[11px] font-semibold shrink-0 cursor-pointer transition"
            >
              Verify Key
            </button>
          </div>
        )}

        {/* First-Contact Out-of-Band Verification Notice */}
        {!conversation.isBot && !conversation.isGroup && !peerKeyChange && !isKeyVerifiedOutOfBand && (
            <div className="relative z-20 px-3 sm:px-4 py-1.5 bg-[var(--tg-sidebar)]/95 border-b border-[var(--tg-border)] flex items-center justify-between gap-2 shrink-0">
              <span className="text-[11px] text-[var(--tg-muted)] truncate">
                Compare Safety Number with{' '}
                <strong className="text-[var(--tg-text)]">@{conversation.peer.username}</strong> to verify E2EE identity.
              </span>
              <button
                type="button"
                onClick={() => setSafetyModalOpen(true)}
                className="px-2.5 py-0.5 rounded-full bg-[var(--tg-accent)]/15 hover:bg-[var(--tg-accent)]/25 text-[var(--tg-accent)] text-[10.5px] font-semibold shrink-0 cursor-pointer transition"
              >
                Verify
              </button>
            </div>
          )}

        {/* Telegram Pinned Message Banner */}
        {pinnedMessage && (
          <div className="relative z-20 px-3 sm:px-4 py-1.5 bg-[var(--tg-sidebar)] border-b border-[var(--tg-border)] flex items-center justify-between gap-2 shrink-0">
            <button
              type="button"
              onClick={() => jumpToMessage(pinnedMessage.id)}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
            >
              <div className="w-[3px] h-7 rounded-full bg-[var(--tg-accent)] shrink-0" />
              <div className="min-w-0">
                <div className="text-[11px] font-semibold text-[var(--tg-accent)] flex items-center gap-1">
                  <Pin className="w-3 h-3" /> Pinned Message
                </div>
                <div className="text-xs text-[var(--tg-muted)] truncate">
                  {pinnedMessage.decrypted?.text
                    ? formatPreviewText(pinnedMessage.decrypted.text)
                    : pinnedMessage.decrypted?.media?.fileName ??
                      `[${pinnedMessage.decrypted?.kind ?? 'Encrypted'}]`}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => handlePin(pinnedMessage)}
              className="p-1.5 text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
              title="Unpin"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* In-Chat Search Bar */}
        <AnimatePresence>
          {searchOpen && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="relative z-20 px-4 py-2 bg-[var(--tg-sidebar)] border-b border-[var(--tg-border)] flex items-center gap-2"
            >
              <Search className="w-3.5 h-3.5 text-[var(--tg-muted)]" />
              <input
                type="text"
                value={inChatQuery}
                onChange={(e) => setInChatQuery(e.target.value)}
                placeholder="Search decrypted messages..."
                autoFocus
                className="flex-1 bg-transparent text-xs focus:outline-none"
              />
              <button
                type="button"
                onClick={() => {
                  setInChatQuery('');
                  setSearchOpen(false);
                }}
                className="text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Message Stream */}
        <div
          ref={scrollContainerRef}
          onScroll={() => {
            if (scrollRafRef.current !== null) return;
            scrollRafRef.current = window.requestAnimationFrame(() => {
              scrollRafRef.current = null;
              const el = scrollContainerRef.current;
              if (!el) return;
              const next = el.scrollHeight - el.scrollTop - el.clientHeight > 180;
              if (next !== showScrollDownRef.current) {
                showScrollDownRef.current = next;
                setShowScrollDown(next);
              }
            });
          }}
          className="relative z-10 flex-1 min-h-0 overflow-y-auto overflow-x-hidden tg-scroll px-3 sm:px-6 py-3"
        >
          <div className="max-w-[720px] mx-auto">
            {visibleMessages.length === 0 && !inChatQuery && isLoadingMessages && (
              <div className="space-y-3 py-6 px-1 animate-pulse">
                <div className="flex justify-start">
                  <div className="h-10 w-44 rounded-[17px] rounded-bl-[4px] bg-black/20 dark:bg-white/10" />
                </div>
                <div className="flex justify-end">
                  <div className="h-12 w-56 rounded-[17px] rounded-br-[4px] bg-black/20 dark:bg-[#2B5278]/50" />
                </div>
                <div className="flex justify-start">
                  <div className="h-14 w-64 rounded-[17px] rounded-bl-[4px] bg-black/20 dark:bg-white/10" />
                </div>
                <div className="flex justify-end">
                  <div className="h-9 w-36 rounded-[17px] rounded-br-[4px] bg-black/20 dark:bg-[#2B5278]/50" />
                </div>
              </div>
            )}

            {visibleMessages.length === 0 && !inChatQuery && !isLoadingMessages && (
              <div className="my-14 mx-auto max-w-[270px] rounded-2xl bg-black/38 dark:bg-[#17212B]/90 p-5 text-center text-white shadow-lg">
                <div className="w-11 h-11 rounded-2xl bg-white/15 flex items-center justify-center mx-auto mb-3">
                  <ShieldCheck className="w-6 h-6 text-emerald-300" />
                </div>
                <div className="text-[14px] font-semibold mb-1">No messages here yet...</div>
                <p className="text-[11.5px] text-white/80 leading-relaxed">
                  End-to-end encrypted with X25519 + AES-256-GCM. Auto-wipes after 36h.
                </p>
              </div>
            )}

            {visibleMessages.map((msg, idx) => {
              const prev = visibleMessages[idx - 1];
              const next = visibleMessages[idx + 1];
              const curDate = dateLabel(msg.createdAt);
              const prevDate = prev ? dateLabel(prev.createdAt) : null;
              const nextDate = next ? dateLabel(next.createdAt) : null;
              const showDatePill = curDate !== prevDate;
              const isGroupStart =
                !prev || prev.senderId !== msg.senderId || prevDate !== curDate;
              const isGroupEnd =
                !next || next.senderId !== msg.senderId || nextDate !== curDate;
              const senderMember =
                conversation.isGroup && msg.senderId !== user?.id
                  ? conversation.members?.find((m) => m.id === msg.senderId)
                  : undefined;
              const groupSenderName =
                conversation.isGroup && msg.senderId !== user?.id && isGroupStart
                  ? senderMember?.displayName ||
                    (senderMember ? `@${senderMember.username}` : 'Member')
                  : undefined;

              return (
                <React.Fragment key={msg.id}>
                  {showDatePill && (
                    <div className="flex justify-center my-3 pointer-events-none">
                      <span className="px-3.5 py-0.5 rounded-full bg-black/48 dark:bg-black/58 backdrop-blur-md border border-white/10 text-white text-[11.5px] font-medium shadow-sm">
                        {curDate}
                      </span>
                    </div>
                  )}
                  <MessageBubble
                    message={msg}
                    isOwn={msg.senderId === user?.id}
                    isGroupStart={isGroupStart}
                    isGroupEnd={isGroupEnd}
                    isHighlighted={highlightedId === msg.id}
                    peerDisplayName={conversation.peer.displayName}
                    senderName={groupSenderName}
                    selectionMode={selectedMsgIds.length > 0}
                    isSelected={selectedMsgIds.includes(msg.id)}
                    onStartSelect={(m) => setSelectedMsgIds([m.id])}
                    onToggleSelect={(m) =>
                      setSelectedMsgIds((prev) =>
                        prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id]
                      )
                    }
                    onVotePoll={(m, idxs) => void handleVotePoll(m, idxs)}
                    onReply={(m) => {
                      setEditingMsg(null);
                      setReplyTo(m);
                      window.setTimeout(() => composerInputRef.current?.focus(), 30);
                    }}
                    onForward={(m) => setForwardMsgs([m])}
                    onPin={handlePin}
                    onEdit={(m) => {
                      setReplyTo(null);
                      setEditingMsg(m);
                      setText(m.decrypted?.text ?? '');
                      window.setTimeout(() => composerInputRef.current?.focus(), 30);
                    }}
                    onDelete={handleDelete}
                    onDispatchScheduled={(m) => void handleDispatchScheduled(m)}
                    onReact={handleReact}
                    onJumpToMessage={jumpToMessage}
                    onOpenLightbox={(url, title) => setLightbox({ url, title })}
                    onMentionClick={(u) => void handleOpenMention(u)}
                  />
                </React.Fragment>
              );
            })}

            {isPeerTyping && (
              <div className="flex justify-start mt-1 mb-2">
                <div className="px-3.5 py-2.5 rounded-[17px] rounded-bl-[3px] tg-bubble-in inline-flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--tg-muted)] tg-dot-1" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--tg-muted)] tg-dot-2" />
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--tg-muted)] tg-dot-3" />
                </div>
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* Scroll to Bottom FAB */}
        <AnimatePresence>
          {showScrollDown && (
            <motion.button
              initial={{ opacity: 0, scale: 0.75, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.75, y: 12 }}
              whileTap={{ scale: 0.9 }}
              transition={{ type: 'spring', stiffness: 420, damping: 28 }}
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="absolute right-4 bottom-24 md:bottom-20 z-20 w-10 h-10 rounded-full tg-glass border border-[var(--tg-border)] shadow-[0_8px_24px_rgba(0,0,0,0.28)] flex items-center justify-center text-[var(--tg-muted)] hover:text-[var(--tg-accent)] cursor-pointer transition-colors"
              aria-label="Scroll to latest messages"
            >
              <ChevronDown className="w-5 h-5" />
            </motion.button>
          )}
        </AnimatePresence>

        {/* Desktop Floating Emoji/Sticker/GIF Popover */}
        <AnimatePresence>
          {drawerTab && (
            <motion.div
              initial={{ opacity: 0, y: 16, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 16, scale: 0.96 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              className="hidden md:block relative z-30 mx-auto w-full max-w-[720px] px-4 mb-1.5"
            >
              <div className="w-[360px] rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-[0_16px_48px_rgba(0,0,0,0.32)] overflow-hidden">
                {emojiDrawerContent}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Reply / Edit Banner */}
        {(replyTo || editingMsg) && (
          <div className="relative z-20 mx-auto w-full max-w-[720px] px-3 sm:px-4 md:mb-1.5">
            <div className="px-3.5 py-2 bg-[var(--tg-sidebar)] border-t md:border border-[var(--tg-border)] md:rounded-2xl md:shadow-lg flex items-center justify-between gap-3">
              <div className="border-l-[3px] border-[var(--tg-accent)] pl-2.5 min-w-0">
                <div className="text-xs font-semibold text-[var(--tg-accent)]">
                  {editingMsg
                    ? 'Edit message'
                    : `Reply to @${
                        replyTo?.senderId === user?.id
                          ? user?.username
                          : conversation.peer.username
                      }`}
                </div>
                <div className="text-xs text-[var(--tg-muted)] truncate">
                  {editingMsg
                    ? editingMsg.decrypted?.text ?? '[Encrypted media]'
                    : replyTo?.decrypted?.text
                    ? formatPreviewText(replyTo.decrypted.text)
                    : '[Encrypted media]'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setReplyTo(null);
                  setEditingMsg(null);
                  if (editingMsg) setText('');
                }}
                className="p-1 text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* =================================================================== */}
        {/* COMPOSER BAR: Sleek Rounded Pill on Mobile + Floating Tail Desktop  */}
        {/* =================================================================== */}
        <footer className="relative z-20 px-2.5 sm:px-3 md:px-4 py-2 md:pt-0.5 md:pb-3.5 pb-safe bg-[var(--tg-sidebar)] border-t border-[var(--tg-border)] md:bg-transparent md:border-t-0 shrink-0">
          {conversation.isBot ? (
            <div className="max-w-md mx-auto py-2 md:py-2.5 md:px-5 md:rounded-full md:bg-[var(--tg-sidebar)] md:border md:border-[var(--tg-border)] md:shadow-lg text-center text-xs font-medium text-[var(--tg-muted)] flex items-center justify-center gap-1.5">
              <BadgeCheck className="w-4 h-4 text-amber-400" />
              Official OutPostChat Announcements • Read-only
            </div>
          ) : conversation.isBlockedByMe ? (
            <div className="max-w-md mx-auto py-2 md:py-2.5 md:px-5 md:rounded-full md:bg-[var(--tg-sidebar)] md:border md:border-rose-500/30 md:shadow-lg text-center text-xs font-medium flex items-center justify-center gap-2">
              <Ban className="w-4 h-4 text-rose-400" />
              <span className="text-[var(--tg-muted)]">You blocked @{conversation.peer.username}</span>
              <button
                type="button"
                onClick={() => void handleToggleBlockPeer()}
                className="text-[var(--tg-accent)] font-semibold hover:underline cursor-pointer"
              >
                Unblock
              </button>
            </div>
          ) : conversation.hasBlockedMe ? (
            <div className="max-w-md mx-auto py-2 md:py-2.5 md:px-5 md:rounded-full md:bg-[var(--tg-sidebar)] md:border md:border-[var(--tg-border)] md:shadow-lg text-center text-xs font-medium text-[var(--tg-muted)] flex items-center justify-center gap-1.5">
              <Ban className="w-4 h-4 text-rose-400" />
              You cannot send messages to this user
            </div>
          ) : (
            <div className="max-w-[720px] mx-auto flex items-end gap-2 relative">
              <input
                ref={photoInputRef}
                type="file"
                accept="image/*,video/*"
                onChange={handlePhotoVideoPick}
                className="hidden"
              />
              <input
                ref={docInputRef}
                type="file"
                onChange={handleDocPick}
                className="hidden"
              />

              {/* Attachment Sheet (Mobile Bottom Sheet / Desktop Popover) */}
              <AnimatePresence>
                {attachOpen && (
                  <>
                    <motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      onClick={() => setAttachOpen(false)}
                      className="fixed inset-0 z-20 bg-black/40"
                    />
                    <motion.div
                      initial={{ opacity: 0, y: 18, scale: 0.96 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 18, scale: 0.96 }}
                      transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                      className="absolute bottom-14 right-0 left-0 sm:left-auto sm:right-14 sm:w-80 rounded-t-3xl sm:rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-4 z-30"
                    >
                      <div className="grid grid-cols-4 gap-3 text-center">
                        <button
                          type="button"
                          onClick={() => photoInputRef.current?.click()}
                          className="flex flex-col items-center gap-1.5 cursor-pointer group"
                        >
                          <span className="w-12 h-12 rounded-full bg-sky-500 text-white flex items-center justify-center shadow-md group-active:scale-95 transition">
                            <ImageIcon className="w-5 h-5" />
                          </span>
                          <span className="text-[11px] font-medium">Gallery</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => docInputRef.current?.click()}
                          className="flex flex-col items-center gap-1.5 cursor-pointer group"
                        >
                          <span className="w-12 h-12 rounded-full bg-violet-500 text-white flex items-center justify-center shadow-md group-active:scale-95 transition">
                            <FileText className="w-5 h-5" />
                          </span>
                          <span className="text-[11px] font-medium">File</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setViewOnce((v) => !v);
                            setAttachOpen(false);
                          }}
                          className="flex flex-col items-center gap-1.5 cursor-pointer group"
                        >
                          <span
                            className={`w-12 h-12 rounded-full flex items-center justify-center shadow-md group-active:scale-95 transition ${
                              viewOnce
                                ? 'bg-amber-500 text-black'
                                : 'bg-amber-500/85 text-white'
                            }`}
                          >
                            <Flame className="w-5 h-5" />
                          </span>
                          <span className="text-[11px] font-medium">
                            {viewOnce ? 'Burn ON' : 'View-Once'}
                          </span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setAttachOpen(false);
                            onStartCall(conversation.id, conversation.peer);
                          }}
                          className="flex flex-col items-center gap-1.5 cursor-pointer group"
                        >
                          <span className="w-12 h-12 rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-md group-active:scale-95 transition">
                            <Phone className="w-5 h-5" />
                          </span>
                          <span className="text-[11px] font-medium">
                            {conversation.isGroup ? 'Voice' : 'Call'}
                          </span>
                        </button>
                        {conversation.isGroup && (
                          <button
                            type="button"
                            onClick={() => {
                              setAttachOpen(false);
                              setPollModalOpen(true);
                            }}
                            className="col-span-4 mt-1 py-2.5 rounded-2xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] flex items-center justify-center gap-2 text-xs font-semibold text-[var(--tg-accent)] cursor-pointer transition"
                          >
                            <BarChart2 className="w-4 h-4" /> Create Encrypted Poll
                          </button>
                        )}
                      </div>
                    </motion.div>
                  </>
                )}
              </AnimatePresence>

              {/* Group @mention Autocomplete Floating List */}
              <AnimatePresence>
                {conversation.isGroup && mentionQuery && mentionCandidates.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0, y: 10, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 10, scale: 0.98 }}
                    transition={{ duration: 0.14 }}
                    className="absolute bottom-14 left-0 right-12 sm:right-auto sm:w-80 rounded-2xl bg-[var(--tg-sidebar)]/98 backdrop-blur-xl border border-[var(--tg-border)] shadow-2xl overflow-hidden z-30 p-1.5"
                  >
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[var(--tg-muted)]">
                      Mention Member
                    </div>
                    <div className="max-h-52 overflow-y-auto tg-scroll space-y-0.5">
                      {mentionCandidates.map((m, idx) => (
                        <button
                          key={m.id}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            insertMention(m);
                          }}
                          className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-xl text-left transition cursor-pointer ${
                            idx === mentionActiveIdx
                              ? 'bg-[var(--tg-accent)]/15 text-[var(--tg-text)]'
                              : 'hover:bg-[var(--tg-surface)]'
                          }`}
                        >
                          <Avatar
                            username={m.username}
                            displayName={m.displayName}
                            avatarUrl={m.avatarUrl}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold truncate flex items-center gap-1">
                              <span className="truncate">{m.displayName}</span>
                              <VerifiedBadge user={m} />
                            </div>
                            <div className="text-[11px] text-[var(--tg-muted)] truncate">
                              @{m.username}
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Telegram-Style Vertical Text Formatting Menu */}
              <AnimatePresence>
                {formatMenuOpen && (
                  <>
                    <div
                      onClick={() => setFormatMenuOpen(false)}
                      className="fixed inset-0 z-20"
                    />
                    <motion.div
                      initial={{ opacity: 0, y: 10, scale: 0.94 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 10, scale: 0.94 }}
                      transition={{ duration: 0.14 }}
                      className="absolute bottom-14 left-10 w-44 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-[0_14px_38px_rgba(0,0,0,0.36)] overflow-hidden z-30 py-1 text-[13.5px]"
                    >
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyComposerFormat('spoiler');
                        }}
                        className="w-full px-4 py-2 text-left font-medium hover:bg-[var(--tg-surface)] cursor-pointer flex items-center justify-between"
                      >
                        <span>Spoiler</span>
                        <span className="text-[10px] opacity-60 font-mono">|| ||</span>
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyComposerFormat('bold');
                        }}
                        className="w-full px-4 py-2 text-left font-bold hover:bg-[var(--tg-surface)] cursor-pointer flex items-center justify-between"
                      >
                        <span>Bold</span>
                        <span className="text-[10px] font-normal opacity-60 font-mono">**</span>
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyComposerFormat('italic');
                        }}
                        className="w-full px-4 py-2 text-left italic hover:bg-[var(--tg-surface)] cursor-pointer flex items-center justify-between"
                      >
                        <span>Italic</span>
                        <span className="text-[10px] not-italic opacity-60 font-mono">*</span>
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyComposerFormat('mono');
                        }}
                        className="w-full px-4 py-2 text-left font-mono text-[13px] hover:bg-[var(--tg-surface)] cursor-pointer flex items-center justify-between"
                      >
                        <span>Mono</span>
                        <span className="text-[10px] opacity-60">`</span>
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyComposerFormat('code');
                        }}
                        className="w-full px-4 py-2 text-left hover:bg-[var(--tg-surface)] cursor-pointer flex items-center justify-between"
                      >
                        <span>Code</span>
                        <span className="text-[10px] opacity-60 font-mono">```</span>
                      </button>
                      <div className="border-t border-[var(--tg-border)] mt-1 pt-1">
                        <button
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setFormatMenuOpen(false);
                          }}
                          className="w-full px-4 py-2 text-left font-semibold hover:bg-[var(--tg-surface)] cursor-pointer flex items-center gap-2.5"
                        >
                          <ArrowLeft className="w-4 h-4" /> Back
                        </button>
                      </div>
                    </motion.div>
                  </>
                )}
              </AnimatePresence>

              {/* Silent Send & Schedule Send Popover */}
              <AnimatePresence>
                {sendMenuOpen && (
                  <>
                    <div
                      onClick={() => setSendMenuOpen(false)}
                      className="fixed inset-0 z-20"
                    />
                    <motion.div
                      initial={{ opacity: 0, y: 10, scale: 0.94 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 10, scale: 0.94 }}
                      transition={{ duration: 0.14 }}
                      className="absolute bottom-14 right-0 w-56 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl overflow-hidden z-30 py-1.5 text-[13px]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setSendMenuOpen(false);
                          void handleSendText(undefined, { silent: true });
                        }}
                        className="w-full px-3.5 py-2.5 flex items-center gap-2.5 hover:bg-[var(--tg-surface)] cursor-pointer text-left font-medium"
                      >
                        <BellOff className="w-4 h-4 text-[var(--tg-accent)] shrink-0" />
                        <span>Send Without Sound</span>
                      </button>
                      <button
                        type="button"
                        onClick={openScheduleModal}
                        className="w-full px-3.5 py-2.5 flex items-center gap-2.5 hover:bg-[var(--tg-surface)] cursor-pointer text-left font-medium"
                      >
                        <CalendarClock className="w-4 h-4 text-amber-400 shrink-0" />
                        <span>Schedule Message</span>
                      </button>
                    </motion.div>
                  </>
                )}
              </AnimatePresence>

              {recording ? (
                <div className="flex-1 flex items-center justify-between px-4 py-2 rounded-2xl tg-glass md:shadow-lg border border-rose-500/35">
                  <div className="flex items-center gap-2.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
                    <span className="flex items-end gap-[2px] h-3.5" aria-hidden="true">
                      <span className="w-[2.5px] h-2 rounded-full bg-rose-400 tg-dot-1" />
                      <span className="w-[2.5px] h-3.5 rounded-full bg-rose-500 tg-dot-2" />
                      <span className="w-[2.5px] h-2.5 rounded-full bg-rose-400 tg-dot-3" />
                    </span>
                    <span className="text-xs font-semibold text-rose-500 dark:text-rose-300 tabular-nums">
                      {recSec}s • Recording voice
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => stopAndSendVoice(true)}
                      className="px-2.5 py-1 rounded-lg text-xs text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => stopAndSendVoice(false)}
                      className="p-2 rounded-full bg-[var(--tg-accent)] text-white cursor-pointer"
                      title="Send Voice Note"
                    >
                      <Square className="w-3.5 h-3.5 fill-current" />
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  onSubmit={handleSendText}
                  className="flex-1 min-w-0 flex items-end gap-2"
                >
                  {/* Input Pill (Frosted Surface Pill on Mobile, Floating Tail on Desktop) */}
                  <div className="relative flex-1 min-w-0 flex items-end gap-1 bg-[var(--tg-surface)]/90 backdrop-blur-lg border border-[var(--tg-border)] focus-within:border-[var(--tg-accent)]/60 rounded-[24px] px-1.5 py-0.5 md:border md:border-[var(--tg-border)] md:bg-[var(--tg-sidebar)]/95 md:backdrop-blur-xl md:rounded-[22px] md:rounded-br-[4px] md:px-2 md:py-1 md:shadow-[0_6px_22px_rgba(0,0,0,0.2)] transition-colors">
                    {/* Desktop Composer Tail */}
                    <svg
                      viewBox="0 0 11 20"
                      width="11"
                      height="20"
                      className="hidden md:block absolute bottom-0 -right-[7px] text-[var(--tg-sidebar)] pointer-events-none"
                    >
                      <path
                        fill="currentColor"
                        d="M0 20c5.5 0 9.5-3.2 11-8.5C9 15 5 17 0 17v3z"
                      />
                    </svg>

                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('selection');
                        setDrawerTab((t) => (t ? null : 'emoji'));
                      }}
                      className={`p-2 mb-0.5 rounded-full transition cursor-pointer shrink-0 ${
                        drawerTab
                          ? 'text-[var(--tg-accent)] bg-[var(--tg-accent)]/10'
                          : 'text-[var(--tg-muted)] hover:text-[var(--tg-accent)] hover:bg-[var(--tg-surface)]'
                      }`}
                      title="Emojis, Stickers & GIFs"
                    >
                      <Smile className="w-[22px] h-[22px]" />
                    </button>

                    <textarea
                      ref={composerInputRef}
                      rows={1}
                      value={text}
                      onPaste={handlePasteMedia}
                      onSelect={syncComposerSelection}
                      onMouseUp={syncComposerSelection}
                      onKeyUp={(e) => {
                        syncComposerSelection();
                        syncMentionFromInput(
                          e.currentTarget.value,
                          e.currentTarget.selectionStart
                        );
                      }}
                      onTouchEnd={syncComposerSelection}
                      onKeyDown={(e) => {
                        if (conversation.isGroup && mentionQuery && mentionCandidates.length > 0) {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            setMentionActiveIdx((i) => (i + 1) % mentionCandidates.length);
                            return;
                          }
                          if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setMentionActiveIdx(
                              (i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length
                            );
                            return;
                          }
                          if (e.key === 'Enter' || e.key === 'Tab') {
                            e.preventDefault();
                            const target = mentionCandidates[mentionActiveIdx] ?? mentionCandidates[0];
                            if (target) insertMention(target);
                            return;
                          }
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setMentionQuery(null);
                            return;
                          }
                        }
                        if (e.key === 'Enter' && !e.shiftKey && window.innerWidth >= 768) {
                          e.preventDefault();
                          void handleSendText();
                        }
                      }}
                      onChange={(e) => {
                        handleTypingChange(e.target.value);
                        syncMentionFromInput(e.target.value, e.target.selectionStart);
                        e.target.style.height = 'auto';
                        e.target.style.height = `${Math.min(120, e.target.scrollHeight)}px`;
                      }}
                      placeholder={
                        uploading
                          ? 'Encrypting & uploading...'
                          : viewOnce
                          ? 'View-once message (burns 10s after read)...'
                          : 'Message'
                      }
                      className="flex-1 min-w-0 resize-none max-h-[120px] bg-transparent text-[16px] md:text-[14.5px] leading-snug py-2.5 px-1 focus:outline-none placeholder:text-[var(--tg-muted)] tg-scroll"
                    />

                    {text.length > 0 && (
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setFormatMenuOpen((v) => !v);
                        }}
                        title="Text formatting (Spoiler, Bold, Italic, Mono, Code)"
                        className={`p-1.5 mb-1 rounded-full transition cursor-pointer shrink-0 ${
                          formatMenuOpen
                            ? 'text-[var(--tg-accent)] bg-[var(--tg-accent)]/12'
                            : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)] hover:bg-[var(--tg-surface)]'
                        }`}
                      >
                        <Type className="w-4 h-4" />
                      </button>
                    )}

                    {viewOnce && (
                      <button
                        type="button"
                        onClick={() => setViewOnce(false)}
                        title="Tap to turn off View-Once"
                        className="mb-1.5 inline-flex items-center gap-1 px-2 py-1 rounded-full bg-amber-500/15 text-amber-500 dark:text-amber-400 text-[10px] font-semibold shrink-0 cursor-pointer"
                      >
                        <Flame className="w-3 h-3" /> 10s
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('selection');
                        setAttachOpen((v) => !v);
                      }}
                      disabled={uploading}
                      className="p-2 mb-0.5 rounded-full hover:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] transition cursor-pointer shrink-0"
                      title="Attach Encrypted Media"
                    >
                      <Paperclip className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Send / Mic Button (hold or right-click Send for Silent / Schedule) */}
                  {text.trim() ? (
                    <motion.button
                      key="send-btn"
                      initial={{ scale: 0.85 }}
                      animate={{ scale: 1 }}
                      whileTap={{ scale: 0.9 }}
                      type="submit"
                      onPointerDown={() => {
                        sendLongPressedRef.current = false;
                        if (sendHoldTimerRef.current) {
                          window.clearTimeout(sendHoldTimerRef.current);
                        }
                        sendHoldTimerRef.current = window.setTimeout(() => {
                          sendLongPressedRef.current = true;
                          triggerHaptic('medium');
                          setSendMenuOpen(true);
                        }, 420);
                      }}
                      onPointerUp={() => {
                        if (sendHoldTimerRef.current) {
                          window.clearTimeout(sendHoldTimerRef.current);
                          sendHoldTimerRef.current = null;
                        }
                      }}
                      onPointerCancel={() => {
                        if (sendHoldTimerRef.current) {
                          window.clearTimeout(sendHoldTimerRef.current);
                          sendHoldTimerRef.current = null;
                        }
                      }}
                      onPointerLeave={() => {
                        if (sendHoldTimerRef.current) {
                          window.clearTimeout(sendHoldTimerRef.current);
                          sendHoldTimerRef.current = null;
                        }
                      }}
                      onClick={(e) => {
                        if (sendLongPressedRef.current) {
                          sendLongPressedRef.current = false;
                          e.preventDefault();
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        triggerHaptic('medium');
                        setSendMenuOpen(true);
                      }}
                      className="w-10 h-10 md:w-[46px] md:h-[46px] rounded-full bg-gradient-to-tr from-[#267CE0] to-[#4CA6FB] hover:brightness-110 text-white flex items-center justify-center shadow-[0_4px_14px_rgba(47,136,232,0.42)] transition-all cursor-pointer shrink-0 select-none"
                      title="Send (Hold or Right-click for Silent / Schedule)"
                    >
                      <Send className="w-[18px] h-[18px] ml-0.5" />
                    </motion.button>
                  ) : (
                    <motion.button
                      key="mic-btn"
                      initial={{ scale: 0.85 }}
                      animate={{ scale: 1 }}
                      whileTap={{ scale: 0.9 }}
                      type="button"
                      onClick={startVoiceRecording}
                      className="w-10 h-10 md:w-[46px] md:h-[46px] rounded-full md:bg-[var(--tg-sidebar)] md:shadow-[0_2px_10px_rgba(0,0,0,0.16)] hover:bg-[var(--tg-surface)] text-[var(--tg-muted)] hover:text-[var(--tg-accent)] flex items-center justify-center transition-colors cursor-pointer shrink-0"
                      title="Record Encrypted Voice Note"
                    >
                      <Mic className="w-5 h-5" />
                    </motion.button>
                  )}
                </form>
              )}
            </div>
          )}
        </footer>

        {/* Mobile Docked Emoji / Sticker / GIF Keyboard Drawer */}
        <AnimatePresence>
          {drawerTab && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.18 }}
              className="md:hidden relative z-30 bg-[var(--tg-sidebar)] border-t border-[var(--tg-border)] overflow-hidden pb-safe shrink-0"
            >
              {emojiDrawerContent}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* ===================================================================== */}
      {/* DESKTOP 3RD COLUMN: Docked Telegram User Info & Shared Media Sidebar  */}
      {/* ===================================================================== */}
      <AnimatePresence>
        {desktopInfoOpen && (
          <motion.aside
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: 330, opacity: 1 }}
            exit={{ width: 0, opacity: 0 }}
            transition={{ type: 'tween', duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="hidden lg:block h-full shrink-0 border-l border-[var(--tg-border)] overflow-hidden"
          >
            <div className="w-[330px] h-full">
              <PeerInfoBody
                conversation={conversation}
                isOnline={isPeerOnline}
                messages={rawMessages}
                isDesktopDocked
                onClose={() => setDesktopInfoOpen(false)}
                onStartCall={onStartCall}
                onOpenSearch={() => setSearchOpen(true)}
                onOpenSafety={() => setSafetyModalOpen(true)}
                onSetDisappearingTimer={(sec) => void setDisappearingTimer(sec)}
                onJumpToMessage={jumpToMessage}
                onOpenLightbox={(url, title) => setLightbox({ url, title })}
                onMentionClick={(u) => void handleOpenMention(u)}
              />
            </div>
          </motion.aside>
        )}
      </AnimatePresence>

      {/* Modals */}
      {safetyModalOpen && !conversation.isGroup && (
        <SafetyNumberModal peer={conversation.peer} onClose={() => setSafetyModalOpen(false)} />
      )}

      {groupModalOpen && conversation.isGroup && (
        <EditGroupModal
          conversation={conversation}
          ensureConversationKey={ensureConversationKey}
          broadcastGroupUpdate={(cid, patch) => {
            broadcastToConv(cid, { event: 'group:update', ...patch } as never);
          }}
          onClose={() => setGroupModalOpen(false)}
        />
      )}

      {pendingEditorFile && (
        <MediaEditorModal
          file={pendingEditorFile}
          initialViewOnce={viewOnce}
          onClose={() => setPendingEditorFile(null)}
          onSend={async ({ blob, width, height, caption, viewOnce: vo }) => {
            await uploadAndSendFile(
              blob,
              'image',
              `${pendingEditorFile.name.replace(/\.[^.]+$/, '') || 'image'}.webp`,
              'image/webp',
              { width, height, caption, viewOnce: vo }
            );
          }}
        />
      )}

      {pollModalOpen && conversation.isGroup && (
        <div
          onClick={() => setPollModalOpen(false)}
          className="fixed inset-0 z-50 bg-black/65 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <motion.div
            onClick={(e) => e.stopPropagation()}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="w-full max-w-md rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <BarChart2 className="w-4 h-4 text-[var(--tg-accent)]" /> Create Encrypted Poll
              </h3>
              <button
                type="button"
                onClick={() => setPollModalOpen(false)}
                className="p-1 rounded-lg hover:bg-[var(--tg-surface)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleCreatePoll} className="space-y-3">
              <div>
                <label className="text-xs font-medium text-[var(--tg-muted)]">Question</label>
                <input
                  type="text"
                  value={pollQuestion}
                  onChange={(e) => setPollQuestion(e.target.value)}
                  placeholder="Ask the group..."
                  maxLength={140}
                  required
                  className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm focus:outline-none focus:border-[var(--tg-accent)]"
                />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-medium text-[var(--tg-muted)]">Options</label>
                {pollOptions.map((opt, idx) => (
                  <div key={idx} className="flex gap-1.5">
                    <input
                      type="text"
                      value={opt}
                      onChange={(e) =>
                        setPollOptions((prev) =>
                          prev.map((v, i) => (i === idx ? e.target.value : v))
                        )
                      }
                      placeholder={`Option ${idx + 1}`}
                      maxLength={80}
                      className="flex-1 px-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none focus:border-[var(--tg-accent)]"
                    />
                    {pollOptions.length > 2 && (
                      <button
                        type="button"
                        onClick={() =>
                          setPollOptions((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="p-2 rounded-xl text-rose-400 hover:bg-rose-500/15 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {pollOptions.length < 8 && (
                  <button
                    type="button"
                    onClick={() => setPollOptions((prev) => [...prev, ''])}
                    className="text-xs font-semibold text-[var(--tg-accent)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Option
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between pt-1 text-xs">
                <span>Anonymous Voting</span>
                <input
                  type="checkbox"
                  checked={pollAnonymous}
                  onChange={(e) => setPollAnonymous(e.target.checked)}
                  className="accent-[var(--tg-accent)] cursor-pointer"
                />
              </div>
              <div className="flex items-center justify-between text-xs">
                <span>Multiple Answers</span>
                <input
                  type="checkbox"
                  checked={pollMultiple}
                  onChange={(e) => setPollMultiple(e.target.checked)}
                  className="accent-[var(--tg-accent)] cursor-pointer"
                />
              </div>
              <button
                type="submit"
                className="w-full py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-xs font-semibold cursor-pointer transition"
              >
                Send Poll
              </button>
            </form>
          </motion.div>
        </div>
      )}

      {forwardMsgs && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="w-full max-w-sm rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-5"
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <Forward className="w-4 h-4 text-[var(--tg-accent)]" />
                Forward {forwardMsgs.length > 1 ? `${forwardMsgs.length} messages ` : ''}to...
              </h3>
              <button
                type="button"
                onClick={() => setForwardMsgs(null)}
                className="p-1 rounded-lg hover:bg-[var(--tg-surface)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto tg-scroll space-y-1">
              {useAppStore
                .getState()
                .conversations.filter((c) => !c.isBot)
                .map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => void handleForwardTo(c)}
                    className="w-full flex items-center gap-3 p-2.5 rounded-xl hover:bg-[var(--tg-surface)] transition text-left cursor-pointer"
                  >
                    <Avatar
                      username={c.peer.username}
                      displayName={c.peer.displayName}
                      avatarUrl={c.peer.avatarUrl}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold truncate flex items-center gap-1">
                        <span className="truncate">{c.peer.displayName}</span>
                        <VerifiedBadge user={c.peer} />
                      </div>
                      <div className="text-xs text-[var(--tg-muted)] truncate">
                        @{c.peer.username}
                      </div>
                    </div>
                  </button>
                ))}
            </div>
          </motion.div>
        </div>
      )}

      <AnimatePresence>
        {mobileInfoOpen && (
          <PeerProfileModal
            conversation={conversation}
            isOnline={isPeerOnline}
            messages={rawMessages}
            onClose={() => setMobileInfoOpen(false)}
            onMessage={() => window.setTimeout(() => composerInputRef.current?.focus(), 60)}
            onStartCall={onStartCall}
            onOpenSearch={() => setSearchOpen(true)}
            onOpenSafety={() => setSafetyModalOpen(true)}
            onSetDisappearingTimer={(sec) => void setDisappearingTimer(sec)}
            onJumpToMessage={jumpToMessage}
            onOpenLightbox={(url, title) => setLightbox({ url, title })}
            onMentionClick={(u) => void handleOpenMention(u)}
          />
        )}
      </AnimatePresence>

      {/* Schedule Message Modal */}
      {scheduleModalOpen && (
        <div
          onClick={() => setScheduleModalOpen(false)}
          className="fixed inset-0 z-[75] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-bold text-sm flex items-center gap-2">
                <CalendarClock className="w-4 h-4 text-amber-400" />
                Schedule Encrypted Message
              </h3>
              <button
                type="button"
                onClick={() => setScheduleModalOpen(false)}
                className="p-1.5 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() =>
                  handleConfirmSchedule(new Date(Date.now() + 15 * 60 * 1000).toISOString())
                }
                className="py-2 px-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold cursor-pointer"
              >
                +15 min
              </button>
              <button
                type="button"
                onClick={() =>
                  handleConfirmSchedule(new Date(Date.now() + 60 * 60 * 1000).toISOString())
                }
                className="py-2 px-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold cursor-pointer"
              >
                +1 hour
              </button>
              <button
                type="button"
                onClick={() => {
                  const tmr = new Date();
                  tmr.setDate(tmr.getDate() + 1);
                  tmr.setHours(9, 0, 0, 0);
                  handleConfirmSchedule(tmr.toISOString());
                }}
                className="py-2 px-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold cursor-pointer"
              >
                9:00 AM
              </button>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold uppercase tracking-wider text-[var(--tg-muted)]">
                Custom Date &amp; Time (up to 7 days)
              </label>
              <input
                type="datetime-local"
                value={scheduleInput}
                onChange={(e) => setScheduleInput(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm focus:outline-none focus:border-[var(--tg-accent)]"
              />
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setScheduleModalOpen(false)}
                className="flex-1 py-2.5 rounded-xl bg-[var(--tg-surface)] text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => handleConfirmSchedule()}
                className="flex-1 py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-xs font-bold cursor-pointer"
              >
                Schedule Send
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          className="fixed inset-0 z-[70] bg-black/92 backdrop-blur-xl flex flex-col items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute top-0 inset-x-0 px-4 py-3 pt-safe flex items-center justify-between gap-3 bg-gradient-to-b from-black/75 to-transparent"
          >
            <span className="text-sm font-medium text-white/90 truncate">{lightbox.title}</span>
            <div className="flex items-center gap-2 shrink-0">
              <a
                href={lightbox.url}
                download={lightbox.title.replace(/[/\\?%*:|"<>]/g, '_')}
                className="p-2.5 rounded-full bg-white/12 hover:bg-white/22 text-white transition"
                title="Download image"
              >
                <Download className="w-4 h-4" />
              </a>
              <button
                type="button"
                onClick={() => setLightbox(null)}
                className="p-2.5 rounded-full bg-white/12 hover:bg-white/22 text-white cursor-pointer transition"
                aria-label="Close image preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
          <motion.img
            initial={{ opacity: 0, scale: 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            src={lightbox.url}
            alt={lightbox.title}
            draggable={false}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            className="max-h-[82vh] max-w-full object-contain rounded-xl shadow-2xl"
          />
        </div>
      )}
    </div>
  );
};
