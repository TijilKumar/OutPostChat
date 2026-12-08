import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { apiFetch } from '../lib/api';
import {
  decryptGroupKeyFromMember,
  decryptSignalingPayload,
  deriveCallFrameKey,
  deriveConversationKey,
  encryptSignalingPayload,
  randomBytes,
} from '../lib/crypto';
import { decryptForConversation } from '../lib/messageCrypto';
import { getSupabaseClient } from '../lib/supabaseClient';
import { verifyOrPinPeerKey } from '../lib/keyPinning';
import { useAppStore } from '../store/useAppStore';
import type {
  CallPeerParticipant,
  ConversationSummary,
  EncryptedMessageRecord,
  PublicUser,
} from '../types';
import {
  showIncomingCallNotification,
  showPrivacySafeNotification,
} from './useScreenPrivacy';

type BroadcastEventPayload =
  | { event: 'msg:new'; record: EncryptedMessageRecord }
  | { event: 'msg:edit'; messageId: string; ciphertext: string; iv: string; signature: string; editedAt: string }
  | { event: 'msg:delete_everyone'; messageId: string }
  | { event: 'msg:react'; messageId: string; reactions: Record<string, string> }
  | { event: 'msg:status'; messageId: string; status: 'delivered' | 'read' }
  | { event: 'typing'; senderId: string; isTyping: boolean }
  | { event: 'recording'; senderId: string; isRecording: boolean }
  | { event: 'pin'; messageId: string | null }
  | { event: 'timer:update'; disappearingSeconds: number }
  | { event: 'group:update'; name?: string; username?: string; bio?: string; avatarUrl?: string | null };

type CallSignalPayload =
  | {
      type: 'call:invite';
      callId: string;
      conversationId: string;
      fromUser: PublicUser;
      otherPeers?: PublicUser[];
      supportsFrameE2EE?: boolean;
      encryptedOffer: { iv: string; ct: string };
    }
  | {
      type: 'call:accept';
      callId: string;
      conversationId: string;
      fromUserId: string;
      supportsFrameE2EE?: boolean;
      encryptedAnswer: { iv: string; ct: string };
    }
  | {
      type: 'call:ice';
      callId: string;
      conversationId: string;
      fromUserId: string;
      encryptedCandidate: { iv: string; ct: string };
    }
  | { type: 'call:decline'; callId: string; conversationId: string; fromUserId: string }
  | { type: 'call:end'; callId: string; conversationId: string; fromUserId: string };

function getIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
  ];
  const turnUrl = import.meta.env.VITE_TURN_URLS as string | undefined;
  const turnUser = import.meta.env.VITE_TURN_USERNAME as string | undefined;
  const turnCred = import.meta.env.VITE_TURN_CREDENTIAL as string | undefined;
  if (turnUrl) {
    servers.push({
      urls: turnUrl.split(',').map((s) => s.trim()),
      username: turnUser,
      credential: turnCred,
    });
  }
  return servers;
}

function browserSupportsInsertableStreams(): boolean {
  if (typeof window === 'undefined' || typeof RTCRtpSender === 'undefined') return false;
  const proto = RTCRtpSender.prototype as unknown as { createEncodedStreams?: unknown };
  return typeof proto.createEncodedStreams === 'function';
}

function startRingtone(kind: 'incoming' | 'outgoing'): () => void {
  let stopped = false;
  let ctx: AudioContext | null = null;
  let timer: number | null = null;

  const playBeep = () => {
    if (stopped) return;
    try {
      ctx = ctx ?? new AudioContext();
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = kind === 'incoming' ? 520 : 440;
      gain.gain.setValueAtTime(0.001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.04);
      gain.gain.exponentialRampToValueAtTime(
        0.001,
        ctx.currentTime + (kind === 'incoming' ? 0.45 : 0.6)
      );
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + (kind === 'incoming' ? 0.48 : 0.62));
    } catch {
      // Autoplay policies may block until user interacts
    }
  };

  playBeep();
  timer = window.setInterval(playBeep, kind === 'incoming' ? 1400 : 2200);

  return () => {
    stopped = true;
    if (timer) window.clearInterval(timer);
    if (ctx) void ctx.close().catch(() => {});
  };
}

function attachSenderFrameEncryptor(
  pc: RTCPeerConnection,
  frameKey: CryptoKey
): boolean {
  try {
    let attached = false;
    for (const sender of pc.getSenders()) {
      const s = sender as unknown as {
        createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream };
      };
      if (typeof s.createEncodedStreams === 'function') {
        const streams = s.createEncodedStreams();
        const transformer = new TransformStream({
          async transform(encodedFrame, controller) {
            const data = new Uint8Array(encodedFrame.data);
            const iv = randomBytes(12);
            const ct = await crypto.subtle.encrypt(
              { name: 'AES-GCM', iv: new Uint8Array(iv).buffer },
              frameKey,
              new Uint8Array(data).buffer
            );
            const out = new Uint8Array(12 + ct.byteLength);
            out.set(iv, 0);
            out.set(new Uint8Array(ct), 12);
            encodedFrame.data = out.buffer;
            controller.enqueue(encodedFrame);
          },
        });
        void streams.readable.pipeThrough(transformer).pipeTo(streams.writable).catch(() => {});
        attached = true;
      }
    }
    return attached;
  } catch {
    return false;
  }
}

function attachReceiverFrameDecryptor(
  receiver: RTCRtpReceiver,
  frameKey: CryptoKey
): boolean {
  try {
    const r = receiver as unknown as {
      createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream };
    };
    if (typeof r.createEncodedStreams !== 'function') return false;
    const streams = r.createEncodedStreams();
    const transformer = new TransformStream({
      async transform(encodedFrame, controller) {
        try {
          const data = new Uint8Array(encodedFrame.data);
          if (data.byteLength <= 12) return;
          const iv = data.slice(0, 12);
          const ct = data.slice(12);
          const plain = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: new Uint8Array(iv).buffer },
            frameKey,
            new Uint8Array(ct).buffer
          );
          encodedFrame.data = plain;
          controller.enqueue(encodedFrame);
        } catch {
          // Drop invalid frame
        }
      },
    });
    void streams.readable.pipeThrough(transformer).pipeTo(streams.writable).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

export function useRealtimeAndCalls() {
  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const conversations = useAppStore((s) => s.conversations);
  const activeCall = useAppStore((s) => s.activeCall);
  const privacy = useAppStore((s) => s.privacy);

  const channelsRef = useRef<Map<string, RealtimeChannel>>(new Map());
  const userChannelRef = useRef<RealtimeChannel | null>(null);
  const localBcRef = useRef<BroadcastChannel | null>(null);

  const pcsRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const audioElsRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  // Pre-primed audio element unlocked synchronously during user gesture (critical for mobile!)
  const primedAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingIceMapRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  // Buffer encrypted ICE signals that arrive BEFORE call:invite finishes hydrating
  const earlyEncryptedIceRef = useRef<
    Map<string, Array<Extract<CallSignalPayload, { type: 'call:ice' }>>>
  >(new Map());
  const seenInvitesRef = useRef<Set<string>>(new Set());
  const localStreamRef = useRef<MediaStream | null>(null);
  const stopRingtoneRef = useRef<(() => void) | null>(null);

  // Audio diagnostics & level monitoring
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [remoteLevel, setRemoteLevel] = useState(0);
  const audioMonitorCtxRef = useRef<AudioContext | null>(null);
  const meterRafRef = useRef<number | null>(null);

  const pendingInviteRef = useRef<{
    callId: string;
    conversationId: string;
    fromUser: PublicUser;
    otherPeers: PublicUser[];
    useFrameE2EE: boolean;
    sdp: RTCSessionDescriptionInit;
  } | null>(null);

  const primeMobileAudioElement = useCallback(() => {
    try {
      if (!primedAudioRef.current) {
        const el = document.createElement('audio');
        el.autoplay = true;
        el.setAttribute('playsinline', 'true');
        el.style.position = 'fixed';
        el.style.width = '1px';
        el.style.height = '1px';
        el.style.opacity = '0.001';
        el.style.pointerEvents = 'none';
        document.body.appendChild(el);
        primedAudioRef.current = el;
      }
      // Unlock audio playback context inside user click handler
      void primedAudioRef.current.play().catch(() => {});
      if (!audioMonitorCtxRef.current) {
        audioMonitorCtxRef.current = new AudioContext();
      }
      if (audioMonitorCtxRef.current.state === 'suspended') {
        void audioMonitorCtxRef.current.resume().catch(() => {});
      }
      setAudioBlocked(false);
    } catch {
      // Ignore
    }
  }, []);

  const attachAudioMeter = useCallback((stream: MediaStream, target: 'mic' | 'remote') => {
    try {
      const ctx = audioMonitorCtxRef.current ?? new AudioContext();
      audioMonitorCtxRef.current = ctx;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      const sample = () => {
        if (!localStreamRef.current && target === 'mic') return;
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = Math.min(100, Math.round((sum / data.length / 128) * 100));
        if (target === 'mic') setMicLevel(avg);
        else setRemoteLevel(avg);
        meterRafRef.current = requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    } catch {
      // Ignore analyser error
    }
  }, []);

  const retryAudioPlayback = useCallback(() => {
    primeMobileAudioElement();
    let anyFailed = false;
    for (const audio of audioElsRef.current.values()) {
      audio.muted = false;
      audio.volume = useAppStore.getState().activeCall?.isSpeakerOn === false ? 0.45 : 1;
      void audio.play().catch(() => {
        anyFailed = true;
      });
    }
    if (primedAudioRef.current && primedAudioRef.current.srcObject) {
      primedAudioRef.current.muted = false;
      void primedAudioRef.current.play().catch(() => {
        anyFailed = true;
      });
    }
    setAudioBlocked(anyFailed);
  }, [primeMobileAudioElement]);

  const ensureConversationKey = useCallback(
    async (convId: string, peer: PublicUser): Promise<CryptoKey | null> => {
      const store = useAppStore.getState();
      if (!store.privateKeys || !store.user) return null;
      if (store.conversationKeys[convId]) return store.conversationKeys[convId];

      const convObj = store.conversations.find((c) => c.id === convId);
      if (convObj?.isGroup) {
        if (!convObj.encryptedGroupKey) return null;
        const sender =
          convObj.keySenderId === store.user.id
            ? store.user
            : convObj.members?.find((m) => m.id === convObj.keySenderId);
        if (!sender) return null;
        const { rawGroupKeyBase64, cryptoKey } = await decryptGroupKeyFromMember({
          myIdentityPrivateKeyBase64: store.privateKeys.identityPrivateKey,
          senderIdentityPublicKeyBase64: sender.identityPublicKey,
          senderSigningPublicKeyBase64: sender.signingPublicKey,
          groupId: convId,
          wrappedEnvelope: convObj.encryptedGroupKey,
        });
        store.setRawGroupKey(convId, rawGroupKeyBase64);
        store.setConversationKey(convId, cryptoKey);
        return cryptoKey;
      }

      const pinRes = await verifyOrPinPeerKey(store.user.id, peer);
      if (pinRes.status === 'changed') {
        store.setPeerKeyChange(peer.id, {
          previousFingerprint: pinRes.previousFingerprint,
          newFingerprint: pinRes.newFingerprint,
          detectedAt: Date.now(),
        });
      }
      const key = await deriveConversationKey(
        store.privateKeys.identityPrivateKey,
        peer.identityPublicKey,
        store.user.id,
        peer.id
      );
      store.setConversationKey(convId, key);
      return key;
    },
    []
  );

  const removePeerConnection = useCallback((peerId: string) => {
    const pc = pcsRef.current.get(peerId);
    if (pc) {
      pc.close();
      pcsRef.current.delete(peerId);
    }
    const audio = audioElsRef.current.get(peerId);
    if (audio) {
      audio.srcObject = null;
      if (audio !== primedAudioRef.current) {
        audio.remove();
      }
      audioElsRef.current.delete(peerId);
    }
    pendingIceMapRef.current.delete(peerId);
  }, []);

  const cleanupCall = useCallback(() => {
    stopRingtoneRef.current?.();
    stopRingtoneRef.current = null;
    if (meterRafRef.current) cancelAnimationFrame(meterRafRef.current);
    meterRafRef.current = null;
    setMicLevel(0);
    setRemoteLevel(0);
    setAudioBlocked(false);

    for (const peerId of Array.from(pcsRef.current.keys())) {
      removePeerConnection(peerId);
    }
    if (primedAudioRef.current) {
      primedAudioRef.current.srcObject = null;
    }
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((t) => t.stop());
      localStreamRef.current = null;
    }
    pendingInviteRef.current = null;
  }, [removePeerConnection]);

  const broadcastToConv = useCallback((convId: string, payload: BroadcastEventPayload) => {
    const sb = getSupabaseClient();
    const ch = channelsRef.current.get(convId);
    if (sb && ch) {
      void ch.send({
        type: 'broadcast',
        event: 'conv_event',
        payload,
      });
    }
    localBcRef.current?.postMessage({ scope: 'conv', convId, payload });
  }, []);

  const sendCallSignal = useCallback((targetUserId: string, signal: CallSignalPayload) => {
    const sb = getSupabaseClient();
    if (sb) {
      const ch = sb.channel(`outpost:user:${targetUserId}`);
      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          void ch.send({
            type: 'broadcast',
            event: 'call_signal',
            payload: signal,
          });
          setTimeout(() => void sb.removeChannel(ch), 1500);
        }
      });
    }
    if (!sb || signal.type === 'call:invite') {
      void apiFetch('/api/calls/signal', {
        method: 'POST',
        body: JSON.stringify({
          targetUserId,
          conversationId: signal.conversationId,
          signal,
        }),
      }).catch(() => {});
    }
    localBcRef.current?.postMessage({ scope: 'call', targetUserId, signal });
  }, []);

  const updatePeerStatus = useCallback(
    (peerId: string, status: CallPeerParticipant['status']) => {
      const call = useAppStore.getState().activeCall;
      if (!call) return;
      const nextPeers = call.peers.map((p) =>
        p.user.id === peerId ? { ...p, status } : p
      );
      const anyConnected = nextPeers.some((p) => p.status === 'connected');
      useAppStore.getState().updateActiveCall({
        peers: nextPeers,
        state: anyConnected ? 'connected' : call.state,
        startedAt: anyConnected ? call.startedAt ?? Date.now() : call.startedAt,
      });
    },
    []
  );

  const createPeerConnection = useCallback(
    async (
      callId: string,
      conversationId: string,
      peer: PublicUser,
      enableFrameE2EE: boolean
    ) => {
      const store = useAppStore.getState();
      if (!store.user || !store.privateKeys || !localStreamRef.current) {
        throw new Error('Local audio stream unavailable');
      }
      removePeerConnection(peer.id);

      const convKey = await ensureConversationKey(conversationId, peer);
      if (!convKey) throw new Error('Missing E2EE key');

      const config: RTCConfiguration & { encodedInsertableStreams?: boolean } = {
        iceServers: getIceServers(),
      };
      if (enableFrameE2EE && browserSupportsInsertableStreams()) {
        config.encodedInsertableStreams = true;
      }

      const pc = new RTCPeerConnection(config);
      pcsRef.current.set(peer.id, pc);

      localStreamRef.current.getTracks().forEach((track) => pc.addTrack(track, localStreamRef.current!));

      const frameKey = await deriveCallFrameKey(
        store.privateKeys.identityPrivateKey,
        peer.identityPublicKey,
        callId
      );

      let hasInsertable = false;
      if (enableFrameE2EE && browserSupportsInsertableStreams()) {
        hasInsertable = attachSenderFrameEncryptor(pc, frameKey);
      }

      pc.ontrack = (ev) => {
        if (enableFrameE2EE && ev.receiver && browserSupportsInsertableStreams()) {
          attachReceiverFrameDecryptor(ev.receiver, frameKey);
        }

        const stream = ev.streams?.[0] ?? new MediaStream([ev.track]);
        attachAudioMeter(stream, 'remote');

        // Use the pre-unlocked audio element for primary peer so mobile autoplay succeeds
        let audio = audioElsRef.current.get(peer.id);
        if (!audio) {
          if (primedAudioRef.current && !primedAudioRef.current.srcObject) {
            audio = primedAudioRef.current;
          } else {
            audio = document.createElement('audio');
            audio.autoplay = true;
            audio.setAttribute('playsinline', 'true');
            audio.style.position = 'fixed';
            audio.style.width = '1px';
            audio.style.height = '1px';
            audio.style.opacity = '0.001';
            audio.style.pointerEvents = 'none';
            document.body.appendChild(audio);
          }
          audioElsRef.current.set(peer.id, audio);
        }

        audio.muted = false;
        audio.volume = useAppStore.getState().activeCall?.isSpeakerOn === false ? 0.45 : 1;
        audio.srcObject = stream;

        const tryPlay = () => {
          void audio!.play().then(
            () => setAudioBlocked(false),
            () => setAudioBlocked(true)
          );
        };
        tryPlay();
        ev.track.onunmute = () => tryPlay();
      };

      pc.onicecandidate = async (ev) => {
        if (ev.candidate && store.user) {
          const encryptedCandidate = await encryptSignalingPayload(
            convKey,
            ev.candidate.toJSON()
          );
          sendCallSignal(peer.id, {
            type: 'call:ice',
            callId,
            conversationId,
            fromUserId: store.user.id,
            encryptedCandidate,
          });
        }
      };

      const handleConnected = () => {
        stopRingtoneRef.current?.();
        stopRingtoneRef.current = null;
        updatePeerStatus(peer.id, 'connected');
      };

      pc.oniceconnectionstatechange = () => {
        if (
          pc.iceConnectionState === 'connected' ||
          pc.iceConnectionState === 'completed'
        ) {
          handleConnected();
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          handleConnected();
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          removePeerConnection(peer.id);
          const cur = useAppStore.getState().activeCall;
          if (cur) {
            const remaining = cur.peers.filter((p) => p.user.id !== peer.id);
            if (remaining.length === 0) {
              cleanupCall();
              useAppStore.getState().setActiveCall(null);
            } else {
              useAppStore.getState().updateActiveCall({ peers: remaining });
            }
          }
        }
      };

      return { pc, convKey, hasInsertable };
    },
    [
      attachAudioMeter,
      cleanupCall,
      ensureConversationKey,
      removePeerConnection,
      sendCallSignal,
      updatePeerStatus,
    ]
  );

  const dialPeerIntoRoom = useCallback(
    async (
      callId: string,
      conversationId: string,
      peer: PublicUser,
      otherPeers: PublicUser[] = []
    ) => {
      const store = useAppStore.getState();
      if (!store.user) return false;
      const { pc, convKey, hasInsertable } = await createPeerConnection(
        callId,
        conversationId,
        peer,
        false
      );
      const offer = await pc.createOffer({ offerToReceiveAudio: true });
      await pc.setLocalDescription(offer);
      const encryptedOffer = await encryptSignalingPayload(convKey, offer);

      sendCallSignal(peer.id, {
        type: 'call:invite',
        callId,
        conversationId,
        fromUser: {
          id: store.user.id,
          username: store.user.username,
          displayName: store.user.displayName,
          bio: store.user.bio,
          avatarUrl: store.user.avatarUrl,
          identityPublicKey: store.user.identityPublicKey,
          signingPublicKey: store.user.signingPublicKey,
          lastSeenAt: store.user.lastSeenAt,
        },
        otherPeers,
        supportsFrameE2EE: hasInsertable,
        encryptedOffer,
      });

      return hasInsertable;
    },
    [createPeerConnection, sendCallSignal]
  );

  const handleIncomingConvEvent = useCallback(
    async (convId: string, payload: BroadcastEventPayload) => {
      const store = useAppStore.getState();
      const conv = store.conversations.find((c) => c.id === convId);
      if (!conv || !store.user || !store.privateKeys) return;

      if (payload.event === 'typing') {
        if (payload.senderId !== store.user.id) {
          store.setTyping(convId, payload.isTyping);
        }
        return;
      }

      if (payload.event === 'recording') {
        if (payload.senderId !== store.user.id) {
          store.setRecording(convId, payload.isRecording);
        }
        return;
      }

      if (payload.event === 'pin') {
        store.setPinnedMessage(convId, payload.messageId);
        return;
      }

      if (payload.event === 'timer:update') {
        store.upsertConversation({ ...conv, disappearingSeconds: payload.disappearingSeconds });
        return;
      }

      if (payload.event === 'group:update' && conv.isGroup) {
        store.upsertConversation({
          ...conv,
          peer: {
            ...conv.peer,
            ...(payload.name !== undefined ? { displayName: payload.name } : {}),
            ...(payload.username !== undefined ? { username: payload.username } : {}),
            ...(payload.bio !== undefined ? { bio: payload.bio } : {}),
            ...(payload.avatarUrl !== undefined ? { avatarUrl: payload.avatarUrl } : {}),
          },
        });
        return;
      }

      if (payload.event === 'msg:delete_everyone') {
        store.removeMessage(convId, payload.messageId);
        return;
      }

      if (payload.event === 'msg:react') {
        const list = store.messagesByConv[convId] ?? [];
        const existing = list.find((m) => m.id === payload.messageId);
        if (existing) {
          store.appendOrUpdateMessage(convId, { ...existing, reactions: payload.reactions });
        }
        return;
      }

      if (payload.event === 'msg:status') {
        const list = store.messagesByConv[convId] ?? [];
        const existing = list.find((m) => m.id === payload.messageId);
        if (existing) {
          store.appendOrUpdateMessage(convId, { ...existing, status: payload.status });
        }
        return;
      }

      if (payload.event === 'msg:edit') {
        const key = await ensureConversationKey(convId, conv.peer);
        if (!key) return;
        const list = store.messagesByConv[convId] ?? [];
        const existing = list.find((m) => m.id === payload.messageId);
        if (!existing) return;
        if (!store.privateKeys) return;
        try {
          const dec = await decryptForConversation({
            user: store.user,
            privateKeys: store.privateKeys,
            conv,
            convKey: key,
            record: {
              ...existing,
              ciphertext: payload.ciphertext,
              iv: payload.iv,
              signature: payload.signature,
            },
          });
          store.appendOrUpdateMessage(convId, {
            ...existing,
            ciphertext: payload.ciphertext,
            iv: payload.iv,
            signature: payload.signature,
            isEdited: true,
            editedAt: payload.editedAt,
            decrypted: dec.payload,
            signatureValid: dec.signatureValid,
          });
        } catch {
          // Ignore
        }
        return;
      }

      if (payload.event === 'msg:new') {
        const record = payload.record;
        const isGroupSender = Boolean(
          conv.isGroup && conv.members?.some((m) => m.id === record.senderId)
        );
        if (
          record.conversationId !== convId ||
          (record.senderId !== store.user.id && record.senderId !== conv.peer.id && !isGroupSender)
        ) {
          return;
        }
        const key = await ensureConversationKey(convId, conv.peer);
        if (!key) return;
        if (!store.privateKeys) return;
        try {
          const dec = await decryptForConversation({
            user: store.user,
            privateKeys: store.privateKeys,
            conv,
            convKey: key,
            record,
          });
          store.appendOrUpdateMessage(convId, {
            ...record,
            decrypted: dec.payload,
            signatureValid: dec.signatureValid,
          });

          if (record.senderId !== store.user.id) {
            if (privacy.notificationsEnabled && !store.mutedConvIds[convId]) {
              showPrivacySafeNotification(conv.peer.displayName);
            }
            const nextStatus =
              store.activeConversationId === convId ? 'read' : 'delivered';
            void apiFetch(`/api/messages/${record.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ action: 'status', status: nextStatus }),
            }).then(() => {
              broadcastToConv(convId, {
                event: 'msg:status',
                messageId: record.id,
                status: nextStatus,
              });
            });
          }
        } catch {
          store.appendOrUpdateMessage(convId, {
            ...record,
            signatureValid: false,
            decryptionError: 'Signature or cipher verification failed',
          });
        }
      }
    },
    [ensureConversationKey, privacy.notificationsEnabled, broadcastToConv]
  );

  const handleCallSignal = useCallback(
    async (signal: CallSignalPayload) => {
      const store = useAppStore.getState();
      if (!store.user || !store.privateKeys) return;

      if (signal.type === 'call:decline' || signal.type === 'call:end') {
        const call = store.activeCall;
        if (!call || call.callId !== signal.callId) return;
        removePeerConnection(signal.fromUserId);
        const remaining = call.peers.filter((p) => p.user.id !== signal.fromUserId);
        if (remaining.length === 0) {
          cleanupCall();
          store.setActiveCall(null);
          store.pushToast(
            signal.type === 'call:decline' ? 'Call declined' : 'Call ended',
            'info'
          );
        } else {
          store.updateActiveCall({ peers: remaining });
          store.pushToast('A participant left the call', 'info');
        }
        return;
      }

      if (signal.type === 'call:invite') {
        const dedupeKey = `${signal.callId}:${signal.fromUser?.id}`;
        if (seenInvitesRef.current.has(dedupeKey)) {
          return;
        }
        seenInvitesRef.current.add(dedupeKey);

        let verifiedConv = store.conversations.find((c) => c.id === signal.conversationId);
        if (!verifiedConv) {
          try {
            const res = await apiFetch<{ conversations: ConversationSummary[] }>('/api/conversations');
            for (const c of res.conversations) {
              store.upsertConversation(c);
            }
            verifiedConv = res.conversations.find((c) => c.id === signal.conversationId);
          } catch {
            // Ignore
          }
        }
        if (!verifiedConv || verifiedConv.peer.id !== signal.fromUser?.id) {
          return;
        }
        const verifiedPeer = verifiedConv.peer;

        const useFrameE2EE = Boolean(
          signal.supportsFrameE2EE && browserSupportsInsertableStreams()
        );

        // Auto-accept into existing group call room
        if (store.activeCall && store.activeCall.callId === signal.callId && localStreamRef.current) {
          const key = await ensureConversationKey(signal.conversationId, verifiedPeer);
          if (!key) return;
          const sdp = await decryptSignalingPayload<RTCSessionDescriptionInit>(
            key,
            signal.encryptedOffer
          );
          const { pc } = await createPeerConnection(
            signal.callId,
            signal.conversationId,
            verifiedPeer,
            useFrameE2EE
          );
          await pc.setRemoteDescription(new RTCSessionDescription(sdp));
          for (const cand of pendingIceMapRef.current.get(verifiedPeer.id) ?? []) {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          }
          pendingIceMapRef.current.delete(verifiedPeer.id);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          const encryptedAnswer = await encryptSignalingPayload(key, answer);

          const curCall = useAppStore.getState().activeCall;
          if (curCall) {
            const exists = curCall.peers.some((p) => p.user.id === verifiedPeer.id);
            const nextPeers: CallPeerParticipant[] = exists
              ? curCall.peers.map((p) =>
                  p.user.id === verifiedPeer.id ? { ...p, status: 'connecting' } : p
                )
              : [
                  ...curCall.peers,
                  { user: verifiedPeer, conversationId: signal.conversationId, status: 'connecting' },
                ];
            useAppStore.getState().updateActiveCall({ peers: nextPeers });
          }

          sendCallSignal(verifiedPeer.id, {
            type: 'call:accept',
            callId: signal.callId,
            conversationId: signal.conversationId,
            fromUserId: store.user.id,
            supportsFrameE2EE: useFrameE2EE,
            encryptedAnswer,
          });
          return;
        }

        if (store.activeCall) {
          sendCallSignal(verifiedPeer.id, {
            type: 'call:decline',
            callId: signal.callId,
            conversationId: signal.conversationId,
            fromUserId: store.user.id,
          });
          return;
        }

        const key = await ensureConversationKey(signal.conversationId, verifiedPeer);
        if (!key) return;
        const sdp = await decryptSignalingPayload<RTCSessionDescriptionInit>(
          key,
          signal.encryptedOffer
        );

        const otherPeers = Array.isArray(signal.otherPeers)
          ? signal.otherPeers.filter((p) => p.id !== store.user!.id && p.id !== verifiedPeer.id)
          : [];

        pendingInviteRef.current = {
          callId: signal.callId,
          conversationId: signal.conversationId,
          fromUser: verifiedPeer,
          otherPeers,
          useFrameE2EE,
          sdp,
        };
        stopRingtoneRef.current = startRingtone('incoming');
        showIncomingCallNotification(verifiedPeer.displayName, signal.callId);
        store.setActiveCall({
          callId: signal.callId,
          conversationId: signal.conversationId,
          peer: verifiedPeer,
          peers: [
            { user: verifiedPeer, conversationId: signal.conversationId, status: 'ringing' },
            ...otherPeers.map((op) => ({
              user: op,
              conversationId: '',
              status: 'connecting' as const,
            })),
          ],
          direction: 'incoming',
          state: 'incoming',
          isMuted: false,
          isSpeakerOn: true,
          encryptionBadge: useFrameE2EE ? 'E2EE + DTLS-SRTP' : 'DTLS-SRTP',
        });

        // Drain any ICE candidates that arrived earlier than call:invite
        const earlyKey = `${signal.callId}:${verifiedPeer.id}`;
        const earlyList = earlyEncryptedIceRef.current.get(earlyKey) ?? [];
        earlyEncryptedIceRef.current.delete(earlyKey);
        for (const iceSig of earlyList) {
          const cand = await decryptSignalingPayload<RTCIceCandidateInit>(
            key,
            iceSig.encryptedCandidate
          );
          const list = pendingIceMapRef.current.get(verifiedPeer.id) ?? [];
          list.push(cand);
          pendingIceMapRef.current.set(verifiedPeer.id, list);
        }
        return;
      }

      if (signal.type === 'call:accept') {
        const call = store.activeCall;
        const pc = pcsRef.current.get(signal.fromUserId);
        const peerEntry = call?.peers.find((p) => p.user.id === signal.fromUserId);
        if (!call || !pc || !peerEntry || call.callId !== signal.callId) return;

        const key = await ensureConversationKey(signal.conversationId, peerEntry.user);
        if (!key) return;
        const answer = await decryptSignalingPayload<RTCSessionDescriptionInit>(
          key,
          signal.encryptedAnswer
        );
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        for (const cand of pendingIceMapRef.current.get(signal.fromUserId) ?? []) {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        }
        pendingIceMapRef.current.delete(signal.fromUserId);
        stopRingtoneRef.current?.();
        stopRingtoneRef.current = null;
        updatePeerStatus(signal.fromUserId, 'connected');
        return;
      }

      if (signal.type === 'call:ice') {
        const call = store.activeCall;
        const peerEntry = call?.peers.find((p) => p.user.id === signal.fromUserId);
        if (!call || !peerEntry || call.callId !== signal.callId) {
          // Buffer early ICE signals until call:invite arrives and populates activeCall
          const earlyKey = `${signal.callId}:${signal.fromUserId}`;
          const buf = earlyEncryptedIceRef.current.get(earlyKey) ?? [];
          buf.push(signal);
          earlyEncryptedIceRef.current.set(earlyKey, buf.slice(-40));
          return;
        }
        const key = await ensureConversationKey(signal.conversationId, peerEntry.user);
        if (!key) return;
        const cand = await decryptSignalingPayload<RTCIceCandidateInit>(
          key,
          signal.encryptedCandidate
        );
        const pc = pcsRef.current.get(signal.fromUserId);
        if (pc && pc.remoteDescription) {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        } else {
          const list = pendingIceMapRef.current.get(signal.fromUserId) ?? [];
          list.push(cand);
          pendingIceMapRef.current.set(signal.fromUserId, list);
        }
      }
    },
    [
      cleanupCall,
      createPeerConnection,
      ensureConversationKey,
      removePeerConnection,
      sendCallSignal,
      updatePeerStatus,
    ]
  );

  const startVoiceCall = useCallback(
    async (conversationId: string, peer: PublicUser) => {
      const store = useAppStore.getState();
      if (!store.user || !store.privateKeys || store.activeCall) return;

      // Unlock mobile audio synchronously on user tap
      primeMobileAudioElement();

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        localStreamRef.current = stream;
        attachAudioMeter(stream, 'mic');

        const callId = crypto.randomUUID();
        stopRingtoneRef.current = startRingtone('outgoing');
        store.setActiveCall({
          callId,
          conversationId,
          peer,
          peers: [{ user: peer, conversationId, status: 'ringing' }],
          direction: 'outgoing',
          state: 'outgoing',
          isMuted: false,
          isSpeakerOn: true,
          encryptionBadge: 'DTLS-SRTP',
        });

        await dialPeerIntoRoom(callId, conversationId, peer, []);
      } catch (err) {
        cleanupCall();
        store.setActiveCall(null);
        store.pushToast(
          err instanceof Error ? err.message : 'Microphone permission required for voice calls',
          'danger'
        );
      }
    },
    [attachAudioMeter, cleanupCall, dialPeerIntoRoom, primeMobileAudioElement]
  );

  const addPeerToCall = useCallback(
    async (newPeer: PublicUser) => {
      const store = useAppStore.getState();
      const call = store.activeCall;
      if (!call || !store.user || !localStreamRef.current) return;
      if (newPeer.id === store.user.id) return;
      if (call.peers.some((p) => p.user.id === newPeer.id)) {
        store.pushToast(`@${newPeer.username} is already in this call`, 'info');
        return;
      }

      try {
        const res = await apiFetch<{ conversation: ConversationSummary }>('/api/conversations', {
          method: 'POST',
          body: JSON.stringify({ peerUsername: newPeer.username }),
        });
        store.upsertConversation(res.conversation);
        const convId = res.conversation.id;
        const existingOtherPeers = call.peers.map((p) => p.user);

        store.updateActiveCall({
          peers: [
            ...call.peers,
            { user: newPeer, conversationId: convId, status: 'ringing' },
          ],
        });

        await dialPeerIntoRoom(call.callId, convId, newPeer, existingOtherPeers);
        store.pushToast(`Inviting @${newPeer.username} to encrypted voice chat...`, 'success');
      } catch (err) {
        store.pushToast(
          err instanceof Error ? err.message : `Could not invite @${newPeer.username}`,
          'danger'
        );
      }
    },
    [dialPeerIntoRoom]
  );

  const acceptIncomingCall = useCallback(async () => {
    const store = useAppStore.getState();
    const pending = pendingInviteRef.current;
    if (!pending || !store.user || !store.privateKeys) return;

    // Unlock mobile audio synchronously on user tap
    primeMobileAudioElement();

    try {
      stopRingtoneRef.current?.();
      stopRingtoneRef.current = null;
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      localStreamRef.current = stream;
      attachAudioMeter(stream, 'mic');

      const { pc, convKey, hasInsertable } = await createPeerConnection(
        pending.callId,
        pending.conversationId,
        pending.fromUser,
        pending.useFrameE2EE
      );

      await pc.setRemoteDescription(new RTCSessionDescription(pending.sdp));
      for (const cand of pendingIceMapRef.current.get(pending.fromUser.id) ?? []) {
        await pc.addIceCandidate(new RTCIceCandidate(cand));
      }
      pendingIceMapRef.current.delete(pending.fromUser.id);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const encryptedAnswer = await encryptSignalingPayload(convKey, answer);

      store.updateActiveCall({
        state: 'connected',
        startedAt: Date.now(),
        encryptionBadge: hasInsertable ? 'E2EE + DTLS-SRTP' : 'DTLS-SRTP',
      });
      updatePeerStatus(pending.fromUser.id, 'connected');

      sendCallSignal(pending.fromUser.id, {
        type: 'call:accept',
        callId: pending.callId,
        conversationId: pending.conversationId,
        fromUserId: store.user.id,
        supportsFrameE2EE: hasInsertable,
        encryptedAnswer,
      });

      for (const otherPeer of pending.otherPeers) {
        try {
          const convRes = await apiFetch<{ conversation: ConversationSummary }>(
            '/api/conversations',
            {
              method: 'POST',
              body: JSON.stringify({ peerUsername: otherPeer.username }),
            }
          );
          store.upsertConversation(convRes.conversation);
          const cur = useAppStore.getState().activeCall;
          if (cur) {
            useAppStore.getState().updateActiveCall({
              peers: cur.peers.map((p) =>
                p.user.id === otherPeer.id
                  ? { ...p, conversationId: convRes.conversation.id }
                  : p
              ),
            });
          }
          await dialPeerIntoRoom(pending.callId, convRes.conversation.id, otherPeer, []);
        } catch {
          // Skip unreachable mesh peer
        }
      }
      pendingInviteRef.current = null;
    } catch (err) {
      cleanupCall();
      store.setActiveCall(null);
      store.pushToast(err instanceof Error ? err.message : 'Could not answer call', 'danger');
    }
  }, [
    attachAudioMeter,
    cleanupCall,
    createPeerConnection,
    dialPeerIntoRoom,
    primeMobileAudioElement,
    sendCallSignal,
    updatePeerStatus,
  ]);

  const endOrDeclineCall = useCallback(() => {
    const store = useAppStore.getState();
    const call = store.activeCall;
    if (!call || !store.user) return;
    for (const p of call.peers) {
      if (p.conversationId) {
        sendCallSignal(p.user.id, {
          type: call.state === 'incoming' ? 'call:decline' : 'call:end',
          callId: call.callId,
          conversationId: p.conversationId,
          fromUserId: store.user.id,
        });
      }
    }
    cleanupCall();
    store.setActiveCall(null);
  }, [cleanupCall, sendCallSignal]);

  const toggleMute = useCallback(() => {
    const call = useAppStore.getState().activeCall;
    if (!call || !localStreamRef.current) return;
    const nextMuted = !call.isMuted;
    localStreamRef.current.getAudioTracks().forEach((t) => {
      t.enabled = !nextMuted;
    });
    useAppStore.getState().updateActiveCall({ isMuted: nextMuted });
  }, []);

  const toggleSpeaker = useCallback(() => {
    const call = useAppStore.getState().activeCall;
    if (!call) return;
    const nextSpeaker = !call.isSpeakerOn;
    for (const audio of audioElsRef.current.values()) {
      audio.volume = nextSpeaker ? 1 : 0.45;
    }
    useAppStore.getState().updateActiveCall({ isSpeakerOn: nextSpeaker });
  }, []);

  useEffect(() => {
    if (!user || !privateKeys) return;

    const bc = new BroadcastChannel('outpostchat-realtime');
    localBcRef.current = bc;
    bc.onmessage = (ev) => {
      const data = ev.data as
        | { scope: 'conv'; convId: string; payload: BroadcastEventPayload }
        | { scope: 'call'; targetUserId: string; signal: CallSignalPayload };
      if (data.scope === 'conv') {
        void handleIncomingConvEvent(data.convId, data.payload);
      } else if (data.scope === 'call' && data.targetUserId === user.id) {
        void handleCallSignal(data.signal);
      }
    };

    const sb = getSupabaseClient();
    let presenceChannel: RealtimeChannel | null = null;

    if (sb) {
      presenceChannel = sb.channel('outpost:presence', {
        config: { presence: { key: user.id } },
      });
      presenceChannel
        .on('presence', { event: 'sync' }, () => {
          const state = presenceChannel!.presenceState();
          const map: Record<string, boolean> = {};
          for (const key of Object.keys(state)) {
            map[key] = true;
          }
          useAppStore.getState().setOnlineUsers(map);
        })
        .subscribe(async (status) => {
          if (status === 'SUBSCRIBED') {
            await presenceChannel!.track({ userId: user.id, onlineAt: Date.now() });
          }
        });

      const uChan = sb.channel(`outpost:user:${user.id}`);
      uChan
        .on('broadcast', { event: 'call_signal' }, ({ payload }) => {
          void handleCallSignal(payload as CallSignalPayload);
        })
        .subscribe();
      userChannelRef.current = uChan;
    }

    let signalPollId: number | null = null;
    if (!sb) {
      signalPollId = window.setInterval(async () => {
        try {
          const res = await apiFetch<{ signals: CallSignalPayload[] }>('/api/calls/signal');
          for (const sig of res.signals) {
            await handleCallSignal(sig);
          }
        } catch {
          // Ignore transient poll errors
        }
      }, 750);
    }

    return () => {
      if (signalPollId) window.clearInterval(signalPollId);
      bc.close();
      localBcRef.current = null;
      if (sb) {
        if (presenceChannel) void sb.removeChannel(presenceChannel);
        if (userChannelRef.current) void sb.removeChannel(userChannelRef.current);
        userChannelRef.current = null;
      }
    };
  }, [user, privateKeys, handleIncomingConvEvent, handleCallSignal]);

  useEffect(() => {
    const sb = getSupabaseClient();
    if (!sb || !user || !privateKeys) return;

    const activeIds = new Set(conversations.map((c) => c.id));
    for (const [id, ch] of channelsRef.current.entries()) {
      if (!activeIds.has(id)) {
        void sb.removeChannel(ch);
        channelsRef.current.delete(id);
      }
    }

    for (const conv of conversations) {
      if (!channelsRef.current.has(conv.id)) {
        const ch = sb.channel(`outpost:conv:${conv.id}`);
        ch.on('broadcast', { event: 'conv_event' }, ({ payload }) => {
          void handleIncomingConvEvent(conv.id, payload as BroadcastEventPayload);
        }).subscribe();
        channelsRef.current.set(conv.id, ch);
      }
    }
  }, [conversations, user, privateKeys, handleIncomingConvEvent]);

  return {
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
  };
}
