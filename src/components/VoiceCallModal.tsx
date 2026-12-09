import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Phone,
  PhoneOff,
  Search,
  ShieldCheck,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { triggerHaptic } from '../lib/haptics';
import { useAppStore } from '../store/useAppStore';
import type { ActiveCallInfo, PublicUser } from '../types';
import { Avatar } from './Avatar';
import { VerifiedBadge } from './VerifiedBadge';

interface VoiceCallModalProps {
  call: ActiveCallInfo | null;
  audioBlocked?: boolean;
  micLevel?: number;
  remoteLevel?: number;
  onRetryAudio?: () => void;
  onAccept: () => void;
  onEndOrDecline: () => void;
  onToggleMute: () => void;
  onToggleSpeaker: () => void;
  onAddPeer: (peer: PublicUser) => void;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const VoiceCallModal: React.FC<VoiceCallModalProps> = ({
  call,
  audioBlocked,
  micLevel = 0,
  remoteLevel = 0,
  onRetryAudio,
  onAccept,
  onEndOrDecline,
  onToggleMute,
  onToggleSpeaker,
  onAddPeer,
}) => {
  const user = useAppStore((s) => s.user);
  const conversations = useAppStore((s) => s.conversations);

  const [elapsed, setElapsed] = useState(0);
  const [minimized, setMinimized] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PublicUser[]>([]);

  useEffect(() => {
    if (!call || call.state !== 'connected' || !call.startedAt) {
      setElapsed(0);
      return;
    }
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - call.startedAt!) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [call]);

  useEffect(() => {
    if (!call) {
      setMinimized(false);
      setInviteOpen(false);
      setSearchQuery('');
      setSearchResults([]);
    } else if (call.state === 'incoming') {
      setMinimized(false);
    }
  }, [call]);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@/, '');
    if (!inviteOpen || !q) {
      setSearchResults([]);
      return;
    }
    const t = window.setTimeout(async () => {
      try {
        const res = await apiFetch<{ users: PublicUser[] }>(
          `/api/users/search?q=${encodeURIComponent(q)}`
        );
        setSearchResults(res.users);
      } catch {
        setSearchResults([]);
      }
    }, 200);
    return () => window.clearTimeout(t);
  }, [inviteOpen, searchQuery]);

  const activePeerIds = new Set((call?.peers ?? []).map((p) => p.user.id));
  const quickContacts = conversations
    .map((c) => c.peer)
    .filter((p) => !activePeerIds.has(p.id));
  const candidates = (searchQuery.trim() ? searchResults : quickContacts).filter(
    (p) => !activePeerIds.has(p.id)
  );
  const isGroup = (call?.peers.length ?? 0) > 1;

  return (
    <AnimatePresence>
      {call && minimized && call.state !== 'incoming' ? (
        /* Telegram-style Floating Minimized Call Pill (allows chatting while talking!) */
        <motion.div
          key="call-pill"
          initial={{ y: -30, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -30, opacity: 0 }}
          className="fixed top-3 left-1/2 -translate-x-1/2 z-[80] w-[calc(100%-1.5rem)] max-w-md rounded-2xl bg-gradient-to-r from-[#1A334D] via-[#1E3B58] to-[#172C42] border border-sky-400/30 shadow-2xl px-3.5 py-2.5 flex items-center justify-between gap-3 text-white backdrop-blur-xl"
        >
          <button
            type="button"
            onClick={() => setMinimized(false)}
            className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
          >
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-bold truncate">
                {isGroup
                  ? `Encrypted Voice Chat (${call.peers.length + 1})`
                  : call.peer.displayName}
              </div>
              <div className="text-[10px] text-sky-300 tabular-nums">
                {call.state === 'connected' ? formatDuration(elapsed) : 'Ringing...'} • Tap to expand
              </div>
            </div>
          </button>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onToggleMute();
              }}
              className={`p-2 rounded-full transition cursor-pointer ${
                call.isMuted ? 'bg-white text-slate-900' : 'bg-white/10 hover:bg-white/20'
              }`}
              aria-label="Toggle mute"
            >
              {call.isMuted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => setMinimized(false)}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 transition cursor-pointer"
              aria-label="Expand call"
            >
              <Maximize2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                triggerHaptic('medium');
                onEndOrDecline();
              }}
              className="p-2 rounded-full bg-rose-600 hover:bg-rose-500 transition cursor-pointer"
              aria-label="End call"
            >
              <PhoneOff className="w-4 h-4" />
            </button>
          </div>
        </motion.div>
      ) : call ? (
        <motion.div
          key="call-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-xl flex items-center justify-center p-4"
        >
          <motion.div
            initial={{ scale: 0.92, y: 18 }}
            animate={{ scale: 1, y: 0 }}
            exit={{ scale: 0.92, y: 18 }}
            className="relative overflow-hidden w-full max-w-md rounded-[30px] bg-[radial-gradient(circle_at_top,_rgba(78,164,246,0.22),_transparent_58%),radial-gradient(circle_at_bottom_right,_rgba(16,185,129,0.12),_transparent_45%),linear-gradient(to_bottom,_#192736,_#0C131D)] border border-white/12 shadow-[0_28px_80px_rgba(0,0,0,0.68)] p-6 text-center text-white max-h-[90dvh] overflow-y-auto tg-scroll"
          >
            {/* Top Status & Minimize Bar */}
            <div className="flex items-center justify-between gap-2 mb-6">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/25 text-emerald-300 text-[11px] font-medium">
                <ShieldCheck className="w-3.5 h-3.5" />
                {call.encryptionBadge}
              </div>

              <div className="flex items-center gap-2">
                {isGroup && (
                  <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-sky-500/15 border border-sky-400/25 text-sky-300 text-[11px] font-semibold">
                    <Users className="w-3.5 h-3.5" />
                    {call.peers.length + 1}
                  </div>
                )}
                {call.state !== 'incoming' && (
                  <button
                    type="button"
                    onClick={() => setMinimized(true)}
                    title="Minimize & chat while talking"
                    className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-slate-200 transition cursor-pointer"
                  >
                    <Minimize2 className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {isGroup ? (
              <div className="mb-6">
                <h3 className="text-lg font-bold mb-1">Encrypted Voice Chat</h3>
                <p className="text-xs text-sky-300 tabular-nums mb-4">
                  {call.state === 'connected' ? formatDuration(elapsed) : 'Connecting participants...'}
                </p>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {user && (
                    <div
                      className={`p-3 rounded-2xl bg-white/[0.06] border flex flex-col items-center transition ${
                        !call.isMuted && call.state === 'connected'
                          ? 'border-emerald-400/40 ring-1 ring-emerald-400/20'
                          : 'border-white/10'
                      }`}
                    >
                      <Avatar
                        username={user.username}
                        displayName={user.displayName}
                        avatarUrl={user.avatarUrl}
                        size="md"
                      />
                      <div className="text-xs font-semibold mt-2 truncate w-full flex items-center justify-center gap-1">
                        <span className="truncate">{user.displayName}</span>
                        <VerifiedBadge user={user} />
                      </div>
                      <div className="text-[10px] text-emerald-400 mt-0.5">
                        {call.isMuted ? 'Muted' : 'You • Live'}
                      </div>
                    </div>
                  )}

                  {call.peers.map((p) => (
                    <div
                      key={p.user.id}
                      className={`p-3 rounded-2xl bg-white/[0.06] border flex flex-col items-center transition ${
                        p.status === 'connected'
                          ? 'border-sky-400/35 ring-1 ring-sky-400/15'
                          : 'border-white/10'
                      }`}
                    >
                      <Avatar
                        username={p.user.username}
                        displayName={p.user.displayName}
                        avatarUrl={p.user.avatarUrl}
                        size="md"
                      />
                      <div className="text-xs font-semibold mt-2 truncate w-full flex items-center justify-center gap-1">
                        <span className="truncate">{p.user.displayName}</span>
                        <VerifiedBadge user={p.user} />
                      </div>
                      <div
                        className={`text-[10px] mt-0.5 capitalize ${
                          p.status === 'connected' ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        {p.status}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <>
                <div className="relative mx-auto w-28 h-28 mb-5 flex items-center justify-center">
                  {(call.state === 'incoming' || call.state === 'outgoing') && (
                    <>
                      <span className="absolute inset-0 rounded-full bg-sky-400/20 animate-ping" />
                      <span className="absolute -inset-3 rounded-full border border-sky-400/20 animate-pulse" />
                    </>
                  )}
                  {call.state === 'connected' && (
                    <span
                      style={{
                        transform: `scale(${1 + Math.min(0.28, Math.max(remoteLevel, call.isMuted ? 0 : micLevel) / 140)})`,
                        opacity: Math.max(remoteLevel, call.isMuted ? 0 : micLevel) > 6 ? 0.65 : 0.25,
                      }}
                      className="absolute -inset-2 rounded-full border-2 border-emerald-400/50 transition-transform duration-100 pointer-events-none"
                    />
                  )}
                  <Avatar
                    username={call.peer.username}
                    displayName={call.peer.displayName}
                    avatarUrl={call.peer.avatarUrl}
                    size="xl"
                  />
                </div>

                <h3 className="text-xl font-bold tracking-tight flex items-center justify-center gap-1.5">
                  <span>{call.peer.displayName}</span>
                  <VerifiedBadge user={call.peer} size="md" />
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">@{call.peer.username}</p>

                <div className="mt-3 mb-7 flex flex-col items-center gap-2">
                  <p className="text-sm font-semibold text-sky-300 tabular-nums">
                    {call.state === 'incoming' && 'Incoming Encrypted Voice Call...'}
                    {call.state === 'outgoing' && 'Ringing (Encrypted SDP)...'}
                    {call.state === 'connecting' && 'Negotiating P2P DTLS-SRTP...'}
                    {call.state === 'connected' && formatDuration(elapsed)}
                  </p>

                  {call.state === 'connected' && (
                    <div className="flex flex-col items-center gap-1.5">
                      <div className="flex items-end gap-1 h-5">
                        {[0.55, 0.85, 1, 0.75, 0.95, 0.7, 0.5].map((scale, i) => {
                          const activeLevel = Math.max(remoteLevel, call.isMuted ? 0 : micLevel);
                          const pct = Math.max(20, Math.min(100, Math.round(activeLevel * scale)));
                          return (
                            <span
                              key={i}
                              style={{ height: `${pct}%` }}
                              className={`w-1 rounded-full transition-all duration-100 ${
                                remoteLevel > 8
                                  ? 'bg-emerald-400'
                                  : !call.isMuted && micLevel > 8
                                  ? 'bg-sky-400'
                                  : 'bg-slate-500/60'
                              }`}
                            />
                          );
                        })}
                      </div>
                      <span className="text-[10px] text-slate-400">
                        {remoteLevel > 8
                          ? 'Receiving encrypted voice'
                          : !call.isMuted && micLevel > 8
                          ? 'Mic transmitting'
                          : 'HD Voice connected'}
                      </span>
                    </div>
                  )}

                  {audioBlocked && onRetryAudio && (
                    <button
                      type="button"
                      onClick={onRetryAudio}
                      className="mt-1 px-4 py-2 rounded-full bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold shadow-lg animate-bounce cursor-pointer"
                    >
                      Tap to Enable Call Audio
                    </button>
                  )}
                </div>
              </>
            )}

            {/* Add Participant Drawer inside Active Call */}
            {inviteOpen && call.state !== 'incoming' && (
              <div className="mb-5 p-3 rounded-2xl bg-black/40 border border-white/10 text-left">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-sky-300">
                    Add people to voice chat
                  </span>
                  <button
                    type="button"
                    onClick={() => setInviteOpen(false)}
                    className="p-1 text-slate-400 hover:text-white cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="relative mb-2">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search @username to invite..."
                    className="w-full pl-8 pr-3 py-2 rounded-xl bg-white/10 text-xs text-white placeholder:text-slate-400 focus:outline-none"
                  />
                </div>
                <div className="max-h-36 overflow-y-auto tg-scroll space-y-1">
                  {candidates.length === 0 ? (
                    <div className="text-[11px] text-slate-400 text-center py-3">
                      Search any @username above to invite them
                    </div>
                  ) : (
                    candidates.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          onAddPeer(p);
                          setInviteOpen(false);
                          setSearchQuery('');
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl hover:bg-white/10 transition cursor-pointer"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Avatar
                            username={p.username}
                            displayName={p.displayName}
                            avatarUrl={p.avatarUrl}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <div className="text-xs font-semibold truncate flex items-center gap-1">
                              <span className="truncate">{p.displayName}</span>
                              <VerifiedBadge user={p} />
                            </div>
                            <div className="text-[10px] text-sky-300 truncate">@{p.username}</div>
                          </div>
                        </div>
                        <span className="px-2 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 text-[10px] font-semibold">
                          Invite
                        </span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Telegram-style Labeled Call Controls */}
            {call.state === 'incoming' ? (
              <div className="flex items-center justify-center gap-10">
                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onEndOrDecline}
                    className="w-16 h-16 rounded-full bg-rose-600 hover:bg-rose-500 active:scale-95 flex items-center justify-center shadow-lg transition cursor-pointer"
                    aria-label="Decline call"
                  >
                    <PhoneOff className="w-6 h-6" />
                  </button>
                  <span className="text-[11px] text-slate-300">Decline</span>
                </div>
                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onAccept}
                    className="w-16 h-16 rounded-full bg-emerald-500 hover:bg-emerald-400 active:scale-95 flex items-center justify-center shadow-lg transition cursor-pointer"
                    aria-label="Accept call"
                  >
                    <Phone className="w-6 h-6" />
                  </button>
                  <span className="text-[11px] text-emerald-300 font-medium">Answer</span>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2 max-w-xs mx-auto">
                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onToggleMute}
                    className={`w-12 h-12 rounded-full flex items-center justify-center active:scale-95 transition cursor-pointer ${
                      call.isMuted
                        ? 'bg-white text-slate-900'
                        : 'bg-white/10 hover:bg-white/20 text-white'
                    }`}
                    aria-label="Toggle mute"
                  >
                    {call.isMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
                  </button>
                  <span className="text-[10px] text-slate-300">
                    {call.isMuted ? 'Unmute' : 'Mute'}
                  </span>
                </div>

                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setInviteOpen((v) => !v)}
                    className={`w-12 h-12 rounded-full flex items-center justify-center active:scale-95 transition cursor-pointer ${
                      inviteOpen
                        ? 'bg-sky-500 text-white'
                        : 'bg-white/10 hover:bg-white/20 text-white'
                    }`}
                    aria-label="Add person to call"
                  >
                    <UserPlus className="w-5 h-5" />
                  </button>
                  <span className="text-[10px] text-slate-300">Add</span>
                </div>

                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onToggleSpeaker}
                    className={`w-12 h-12 rounded-full flex items-center justify-center active:scale-95 transition cursor-pointer ${
                      !call.isSpeakerOn
                        ? 'bg-white text-slate-900'
                        : 'bg-white/10 hover:bg-white/20 text-white'
                    }`}
                    aria-label="Toggle speaker"
                  >
                    {call.isSpeakerOn ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
                  </button>
                  <span className="text-[10px] text-slate-300">Speaker</span>
                </div>

                <div className="flex flex-col items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onEndOrDecline}
                    className="w-12 h-12 rounded-full bg-rose-600 hover:bg-rose-500 active:scale-95 flex items-center justify-center shadow-lg transition cursor-pointer"
                    aria-label="End call"
                  >
                    <PhoneOff className="w-5 h-5" />
                  </button>
                  <span className="text-[10px] text-rose-300 font-medium">End</span>
                </div>
              </div>
            )}
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
};
