import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  Bell,
  Camera,
  Check,
  Copy,
  Download,
  EyeOff,
  KeyRound,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { computeSafetyNumber, stripImageMetadata } from '../lib/crypto';
import {
  computePeerKeyFingerprint,
  isPeerKeyVerifiedLocally,
  trustAndMarkPeerKeyVerified,
} from '../lib/keyPinning';
import {
  registerServiceWorkerAndPush,
  unsubscribePush,
} from '../lib/pushClient';
import { createRecoveryMaterial, downloadOpkeyFile } from '../lib/recovery';
import { useAppStore } from '../store/useAppStore';
import type { PublicUser, WallpaperStyle } from '../types';
import { Avatar } from './Avatar';
import { VerifiedBadge } from './VerifiedBadge';

const ToggleSwitch: React.FC<{ checked: boolean }> = ({ checked }) => (
  <span
    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-200 ${
      checked ? 'bg-[var(--tg-accent)]' : 'bg-slate-400/35 dark:bg-slate-600/50'
    }`}
  >
    <span
      className={`inline-block h-4.5 w-4.5 transform rounded-full bg-white shadow transition-transform duration-200 ${
        checked ? 'translate-x-5.5' : 'translate-x-1'
      }`}
    />
  </span>
);

export const ProfileModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const setAuthUser = useAppStore((s) => s.setAuthUser);
  const setPendingRecoveryKit = useAppStore((s) => s.setPendingRecoveryKit);
  const pushToast = useAppStore((s) => s.pushToast);

  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [bio, setBio] = useState(user?.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(user?.avatarUrl ?? null);
  const [saving, setSaving] = useState(false);
  const [backingUp, setBackingUp] = useState(false);

  if (!user) return null;

  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { blob } = await stripImageMetadata(file, 360, 0.85);
      const reader = new FileReader();
      reader.onload = () => setAvatarUrl(String(reader.result));
      reader.readAsDataURL(blob);
      pushToast('EXIF & GPS metadata stripped from avatar', 'success');
    } catch {
      pushToast('Could not process image', 'danger');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await apiFetch<{ user: PublicUser }>('/api/profile/update', {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: displayName.trim(),
          bio: bio.trim(),
          avatarUrl,
        }),
      });
      setAuthUser({
        ...user,
        displayName: res.user.displayName,
        bio: res.user.bio,
        avatarUrl: res.user.avatarUrl,
      });
      pushToast('Profile updated', 'success');
      onClose();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4"
    >
      <motion.div
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, y: 20, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        className="w-full sm:max-w-md rounded-t-[24px] sm:rounded-[24px] bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl overflow-hidden"
      >
        <div className="h-14 px-4 flex items-center justify-between bg-[#517DA2] text-white sm:bg-[var(--tg-sidebar)] sm:text-[var(--tg-text)] dark:bg-[var(--tg-sidebar)] dark:text-[var(--tg-text)] border-b border-[var(--tg-border)]">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="sm:hidden p-1.5 -ml-1 rounded-full active:bg-white/15 cursor-pointer"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h2 className="text-base font-bold">Profile Settings</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="hidden sm:flex p-1.5 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-5 sm:p-6 space-y-4">
          <div className="flex items-center gap-4">
            <div className="relative">
              <Avatar
                username={user.username}
                displayName={displayName || user.displayName}
                avatarUrl={avatarUrl}
                size="xl"
              />
              <label className="absolute bottom-0 right-0 w-7 h-7 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shadow cursor-pointer hover:bg-[var(--tg-accent-hover)]">
                <Camera className="w-3.5 h-3.5" />
                <input type="file" accept="image/*" onChange={handleAvatarChange} className="hidden" />
              </label>
            </div>
            <div className="flex-1 min-w-0">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--tg-surface)] text-xs font-semibold text-[var(--tg-accent)]">
                <Lock className="w-3 h-3" />@{user.username}
                <VerifiedBadge user={user} />
              </div>
              <p className="text-[11px] text-[var(--tg-muted)] mt-1.5 leading-relaxed">
                Username is permanently locked. Photos strip EXIF &amp; GPS locally.
              </p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-[var(--tg-muted)] mb-1">Display Name</label>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={40}
              required
              className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-[var(--tg-muted)] mb-1">Bio</label>
            <textarea
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              maxLength={160}
              rows={3}
              placeholder="Anonymous operator..."
              className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm resize-none focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          <div className="p-3.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-amber-400" />
                Zero-Knowledge Recovery Kit
              </div>
              <button
                type="button"
                disabled={backingUp || !privateKeys}
                onClick={async () => {
                  if (!privateKeys) return;
                  setBackingUp(true);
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
                    const kit = {
                      phrase: mat.phrase,
                      opkeyContent: mat.opkeyContent,
                      username: user.username,
                      createdAt: mat.createdAt,
                    };
                    try {
                      window.localStorage.setItem(
                        `outpost_recovery_kit_v1:${user.id}`,
                        JSON.stringify(kit)
                      );
                    } catch {
                      // Ignore storage quota
                    }
                    downloadOpkeyFile(user.username, mat.opkeyContent);
                    setPendingRecoveryKit(kit);
                    onClose();
                    pushToast('New 12-word recovery kit generated & downloaded', 'success');
                  } catch (err) {
                    pushToast(err instanceof Error ? err.message : 'Backup failed', 'danger');
                  } finally {
                    setBackingUp(false);
                  }
                }}
                className="px-3 py-1.5 rounded-xl bg-[var(--tg-accent)]/15 hover:bg-[var(--tg-accent)]/25 text-[var(--tg-accent)] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                {backingUp ? 'Generating...' : 'New .opkey Backup'}
              </button>
            </div>
            <p className="text-[11px] text-[var(--tg-muted)] leading-relaxed">
              Download a fresh 12-word phrase &amp; <span className="font-mono">.opkey</span> file to reset your password if forgotten.
            </p>
          </div>

          <div className="flex justify-end gap-2 pt-2 pb-safe">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-xs font-semibold hover:bg-[var(--tg-surface)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );
};

export const PrivacySettingsModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const privacy = useAppStore((s) => s.privacy);
  const updatePrivacy = useAppStore((s) => s.updatePrivacy);
  const wallpaper = useAppStore((s) => s.wallpaper);
  const setWallpaper = useAppStore((s) => s.setWallpaper);
  const pushToast = useAppStore((s) => s.pushToast);

  const toggleNotifications = async () => {
    if (!('Notification' in window)) {
      pushToast('Web Notifications are not supported in this browser', 'warning');
      return;
    }
    if (!privacy.notificationsEnabled) {
      const res = await registerServiceWorkerAndPush(true);
      if (Notification.permission === 'granted') {
        updatePrivacy({ notificationsEnabled: true });
        pushToast(
          res.reason
            ? `Notifications enabled (${res.reason})`
            : 'Background push notifications enabled for messages & calls',
          'success'
        );
      } else {
        pushToast(res.reason ?? 'Notification permission denied', 'warning');
      }
    } else {
      await unsubscribePush();
      updatePrivacy({ notificationsEnabled: false });
      pushToast('Notifications disabled', 'info');
    }
  };

  const wallpapers: Array<{ id: WallpaperStyle; label: string }> = [
    { id: 'telegram-doodles', label: 'Telegram Classic' },
    { id: 'outpost-grid', label: 'OutPost Grid' },
    { id: 'obsidian-clean', label: 'Midnight Clean' },
    { id: 'arctic-slate', label: 'Arctic Gradient' },
    { id: 'aurora-borealis', label: 'Aurora Veil' },
    { id: 'sunset-dusk', label: 'Velvet Dusk' },
    { id: 'sakura-mist', label: 'Sakura Mist' },
    { id: 'cyber-topo', label: 'Topographic Matrix' },
    { id: 'lavender-haze', label: 'Lavender Haze' },
  ];

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4"
    >
      <motion.div
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, y: 20, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        className="w-full sm:max-w-md rounded-t-[24px] sm:rounded-[24px] bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl max-h-[92dvh] flex flex-col overflow-hidden"
      >
        <div className="h-14 px-4 flex items-center justify-between bg-[#517DA2] text-white sm:bg-[var(--tg-sidebar)] sm:text-[var(--tg-text)] dark:bg-[var(--tg-sidebar)] dark:text-[var(--tg-text)] border-b border-[var(--tg-border)] shrink-0">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="sm:hidden p-1.5 -ml-1 rounded-full active:bg-white/15 cursor-pointer"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <span className="hidden sm:flex w-7 h-7 rounded-lg bg-[#F59E0B] text-white items-center justify-center">
              <Shield className="w-4 h-4" />
            </span>
            <h2 className="text-base font-bold">Privacy &amp; Chat Wallpaper</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="hidden sm:flex p-1.5 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-3 overflow-y-auto tg-scroll pb-safe">
          {/* Grouped Telegram Settings List */}
          <div className="rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] divide-y divide-[var(--tg-border)] overflow-hidden">
            <button
              type="button"
              onClick={() => updatePrivacy({ blurOnWindowLeave: !privacy.blurOnWindowLeave })}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-3 hover:bg-[var(--tg-surface-hover)] transition text-left cursor-pointer"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium flex items-center gap-1.5">
                  <EyeOff className="w-3.5 h-3.5 text-[var(--tg-accent)]" /> Auto-Blur on Window Leave
                </div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-0.5">
                  Conceals viewport on app-switchers and tab switches
                </div>
              </div>
              <ToggleSwitch checked={privacy.blurOnWindowLeave} />
            </button>

            <button
              type="button"
              onClick={() => updatePrivacy({ blockScreenshots: !privacy.blockScreenshots })}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-3 hover:bg-[var(--tg-surface-hover)] transition text-left cursor-pointer"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium">Screenshot Shortcut Deterrent</div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-0.5">
                  Intercepts PrintScreen, Ctrl/Cmd+S, Ctrl/Cmd+P
                </div>
              </div>
              <ToggleSwitch checked={privacy.blockScreenshots} />
            </button>

            <button
              type="button"
              onClick={() => updatePrivacy({ showWatermark: !privacy.showWatermark })}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-3 hover:bg-[var(--tg-surface-hover)] transition text-left cursor-pointer"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium">Dynamic Anti-Photo Watermark</div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-0.5">
                  Overlays subtle @username + timestamp inside chats
                </div>
              </div>
              <ToggleSwitch checked={privacy.showWatermark} />
            </button>

            <button
              type="button"
              onClick={toggleNotifications}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-3 hover:bg-[var(--tg-surface-hover)] transition text-left cursor-pointer"
            >
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium flex items-center gap-1.5">
                  <Bell className="w-3.5 h-3.5 text-emerald-500" /> Background Web Push
                </div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-0.5">
                  Zero-plaintext alerts when closed
                </div>
              </div>
              <ToggleSwitch checked={privacy.notificationsEnabled} />
            </button>
          </div>

          {/* Visual Telegram Wallpaper Preview Picker */}
          <div className="pt-1">
            <div className="text-xs font-semibold text-[var(--tg-muted)] mb-2 px-1">
              Chat Wallpaper
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {wallpapers.map((w) => {
                const selected = wallpaper === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => setWallpaper(w.id)}
                    className={`group relative rounded-2xl overflow-hidden border-2 transition cursor-pointer text-left ${
                      selected
                        ? 'border-[var(--tg-accent)] shadow-md'
                        : 'border-[var(--tg-border)] hover:border-[var(--tg-muted)]/50'
                    }`}
                  >
                    <div className={`h-16 p-2 flex flex-col justify-between wallpaper-${w.id}`}>
                      <span className="self-start px-2 py-0.5 rounded-lg tg-bubble-in text-[9px] shadow-sm">
                        Hey!
                      </span>
                      <span className="self-end px-2 py-0.5 rounded-lg tg-bubble-out text-[9px] shadow-sm">
                        Encrypted 🔐
                      </span>
                    </div>
                    <div className="px-2.5 py-1.5 bg-[var(--tg-surface)] flex items-center justify-between">
                      <span className="text-[11px] font-semibold truncate">{w.label}</span>
                      {selected && <Check className="w-3.5 h-3.5 text-[var(--tg-accent)] shrink-0" />}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  );
};

export const SafetyNumberModal: React.FC<{
  peer: PublicUser;
  onClose: () => void;
}> = ({ peer, onClose }) => {
  const user = useAppStore((s) => s.user);
  const keyChangesByPeerId = useAppStore((s) => s.keyChangesByPeerId);
  const setPeerKeyChange = useAppStore((s) => s.setPeerKeyChange);
  const bumpVerifiedPinsVersion = useAppStore((s) => s.bumpVerifiedPinsVersion);
  const pushToast = useAppStore((s) => s.pushToast);

  const [blocks, setBlocks] = useState<string[]>([]);
  const [sasFingerprint, setSasFingerprint] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [verifiedLocally, setVerifiedLocally] = useState(false);

  const keyChange = keyChangesByPeerId[peer.id];

  useEffect(() => {
    if (!user) return;
    setVerifiedLocally(isPeerKeyVerifiedLocally(user.id, peer));
    void computeSafetyNumber(user, peer).then(setBlocks);
    void computePeerKeyFingerprint(peer.identityPublicKey, peer.signingPublicKey).then(
      setSasFingerprint
    );
  }, [user, peer]);

  if (!user) return null;

  const markKeyVerified = async () => {
    await trustAndMarkPeerKeyVerified(user.id, peer);
    setPeerKeyChange(peer.id, null);
    bumpVerifiedPinsVersion();
    setVerifiedLocally(true);
    pushToast(`Verified & pinned @${peer.username}'s public keys`, 'success');
  };

  const copySafetyNumber = async () => {
    try {
      await navigator.clipboard.writeText(blocks.join(' '));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <motion.div
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-md rounded-[24px] bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-6"
      >
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-full bg-emerald-500/15 text-emerald-500 dark:text-emerald-400 flex items-center justify-center">
              <ShieldCheck className="w-4 h-4" />
            </span>
            <h2 className="text-base font-bold">Encryption Key Verification</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full hover:bg-[var(--tg-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-xs text-[var(--tg-muted)] leading-relaxed mb-3">
          Compare this 60-digit Safety Number with{' '}
          <span className="inline-flex items-center gap-1 font-semibold text-[var(--tg-text)]">
            @{peer.username}
            <VerifiedBadge user={peer} />
          </span>
          . Matching digits confirm your X25519 + Ed25519 keys are authentic.
        </p>

        {keyChange ? (
          <div className="mb-3 p-3 rounded-2xl bg-rose-500/15 border border-rose-500/35 text-xs text-rose-600 dark:text-rose-200 flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">Public Keys Changed!</div>
              <div className="text-[11px] opacity-90 mt-0.5">
                Previous: <span className="font-mono">{keyChange.previousFingerprint}</span> → New:{' '}
                <span className="font-mono">{keyChange.newFingerprint}</span>.
              </div>
            </div>
          </div>
        ) : verifiedLocally ? (
          <div className="mb-3 px-3 py-2 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-xs text-emerald-600 dark:text-emerald-300 flex items-center gap-2">
            <UserCheck className="w-4 h-4 shrink-0" />
            <span>Fingerprint verified &amp; pinned on this device</span>
          </div>
        ) : null}

        <div className="grid grid-cols-4 gap-2 p-3.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] font-mono text-sm font-semibold text-center tracking-wider mb-3 tabular-nums">
          {blocks.map((b, i) => (
            <div key={i} className="py-1.5 rounded-xl bg-[var(--tg-sidebar)]">
              {b}
            </div>
          ))}
        </div>

        <div className="space-y-1.5 text-[11px] font-mono text-[var(--tg-muted)] bg-[var(--tg-surface)] p-3 rounded-2xl">
          {sasFingerprint && (
            <div className="truncate">
              <span className="text-[var(--tg-text)] font-sans font-semibold">Peer Key SAS:</span>{' '}
              <span className="text-[var(--tg-accent)]">{sasFingerprint}</span>
            </div>
          )}
          <div className="truncate">
            <span className="text-[var(--tg-text)] font-sans font-semibold">X25519:</span>{' '}
            {peer.identityPublicKey}
          </div>
          <div className="truncate">
            <span className="text-[var(--tg-text)] font-sans font-semibold">Ed25519:</span>{' '}
            {peer.signingPublicKey}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 mt-4">
          <button
            type="button"
            onClick={copySafetyNumber}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? 'Copied' : 'Copy Digits'}
          </button>

          <div className="flex items-center gap-2">
            {(!verifiedLocally || keyChange) && (
              <button
                type="button"
                onClick={() => void markKeyVerified()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-semibold cursor-pointer"
              >
                <UserCheck className="w-3.5 h-3.5" /> {keyChange ? 'Accept & Pin Key' : 'Mark Verified'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[var(--tg-accent)] text-white text-xs font-semibold cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );
};
