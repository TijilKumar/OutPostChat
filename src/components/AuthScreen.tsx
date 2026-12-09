import React, { useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertCircle,
  Eye,
  EyeOff,
  FileKey2,
  Flame,
  KeyRound,
  Lock,
  Moon,
  Phone,
  ShieldCheck,
  Sparkles,
  Sun,
  UserCheck,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  generateUserKeyBundle,
  unlockPrivateKeys,
  wrapPrivateKeysWithPassword,
} from '../lib/crypto';
import {
  createRecoveryMaterial,
  deriveRecoveryKdfSecret,
  normalizeRecoveryPhrase,
  parseOpkeyBackupContent,
  unlockPrivateKeysWithRecoveryPhrase,
} from '../lib/recovery';
import {
  createSrpEnrollment,
  finishClientSrpLogin,
  prepareSrpProof,
  startClientSrpLogin,
} from '../lib/srp';
import { useAppStore } from '../store/useAppStore';
import type { AuthSessionUser } from '../types';
import { AppDownloadLinks } from './AppDownloadLinks';

export const AuthScreen: React.FC = () => {
  const user = useAppStore((s) => s.user);
  const needsKeyUnlock = useAppStore((s) => s.needsKeyUnlock);
  const systemState = useAppStore((s) => s.systemState);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const setAuthUser = useAppStore((s) => s.setAuthUser);
  const setPrivateKeys = useAppStore((s) => s.setPrivateKeys);
  const resetSessionState = useAppStore((s) => s.resetSessionState);
  const setPendingRecoveryKit = useAppStore((s) => s.setPendingRecoveryKit);
  const pushToast = useAppStore((s) => s.pushToast);

  const [mode, setMode] = useState<'signin' | 'signup' | 'recover'>('signin');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryPhrase, setRecoveryPhrase] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleUnlockKeys = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setError(null);
    setLoading(true);
    try {
      const keys = await unlockPrivateKeys(
        password,
        user.keySalt,
        user.encryptedPrivateKeys
      );
      setPrivateKeys(keys);
      setPassword('');
      pushToast('Identity keys unlocked in memory', 'success');
    } catch {
      setError('Incorrect password — could not unwrap your local X25519/Ed25519 keys.');
    } finally {
      setLoading(false);
    }
  };

  const handleLogoutInstead = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    resetSessionState();
  };

  const handleOpkeyUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const raw = await file.text();
      const parsed = parseOpkeyBackupContent(raw);
      if (!username.trim()) setUsername(parsed.username);
      setRecoveryPhrase(parsed.recoveryPhrase);
      setError(null);
      pushToast(`Loaded .opkey recovery kit for @${parsed.username}`, 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid .opkey backup file');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const cleanUser = username.trim().toLowerCase();

    if (!/^[a-z0-9_]{3,24}$/.test(cleanUser)) {
      setError('Username must be 3–24 lowercase letters, numbers, or underscores.');
      return;
    }
    if (password.length < 10) {
      setError('Password must be at least 10 characters for strong key protection.');
      return;
    }

    setLoading(true);
    try {
      if (mode === 'recover') {
        const cleanPhrase = normalizeRecoveryPhrase(recoveryPhrase);
        if (cleanPhrase.split(' ').length !== 12) {
          setError('Enter all 12 words of your recovery phrase or load your .opkey file.');
          setLoading(false);
          return;
        }
        const chal = await apiFetch<{ challengeToken: string }>(
          `/api/auth/challenge?username=${encodeURIComponent(cleanUser)}`
        );
        const { a, AHex } = await startClientSrpLogin();
        const initRes = await apiFetch<{
          srpSalt: string;
          B: string;
          srpSessionToken: string;
          recoveryEncryptedKeys: string;
          recoveryKeySalt: string;
        }>('/api/auth/recovery', {
          method: 'POST',
          body: JSON.stringify({
            action: 'init',
            username: cleanUser,
            A: AHex,
            challengeToken: chal.challengeToken,
          }),
        });

        const keys = await unlockPrivateKeysWithRecoveryPhrase(
          cleanPhrase,
          initRes.recoveryKeySalt,
          initRes.recoveryEncryptedKeys
        ).catch(() => {
          throw new Error('Incorrect recovery phrase — could not decrypt vault keys');
        });

        const [{ M1Hex, expectedM2Hex }, newWrapped, newSrp] = await Promise.all([
          finishClientSrpLogin({
            username: cleanUser,
            password: deriveRecoveryKdfSecret(cleanPhrase),
            srpSaltHex: initRes.srpSalt,
            a,
            AHex,
            BHex: initRes.B,
          }),
          wrapPrivateKeysWithPassword(keys, password),
          createSrpEnrollment(cleanUser, password),
        ]);

        const completeRes = await apiFetch<{
          ok: boolean;
          M2: string;
          user: AuthSessionUser;
        }>('/api/auth/recovery', {
          method: 'POST',
          body: JSON.stringify({
            action: 'complete',
            username: cleanUser,
            A: AHex,
            M1: M1Hex,
            srpSessionToken: initRes.srpSessionToken,
            newSrpSalt: newSrp.srpSalt,
            newSrpVerifier: newSrp.srpVerifier,
            newEncryptedPrivateKeys: newWrapped.encryptedPrivateKeys,
            newKeySalt: newWrapped.keySalt,
          }),
        });
        if (completeRes.M2.toLowerCase() !== expectedM2Hex.toLowerCase()) {
          throw new Error('Recovery mutual authentication failed');
        }
        setAuthUser(completeRes.user, keys);
        setRecoveryPhrase('');
        pushToast(`Account @${completeRes.user.username} recovered & password updated!`, 'success');
      } else if (mode === 'signup') {
        if (!displayName.trim()) {
          setError('Display name is required.');
          setLoading(false);
          return;
        }
        const [bundle, srp] = await Promise.all([
          generateUserKeyBundle(password),
          createSrpEnrollment(cleanUser, password),
        ]);
        const recovery = await createRecoveryMaterial(cleanUser, bundle.privateKeys);
        const res = await apiFetch<{ user: AuthSessionUser }>('/api/auth/signup', {
          method: 'POST',
          body: JSON.stringify({
            username: cleanUser,
            displayName: displayName.trim(),
            srpSalt: srp.srpSalt,
            srpVerifier: srp.srpVerifier,
            identityPublicKey: bundle.identityPublicKey,
            signingPublicKey: bundle.signingPublicKey,
            encryptedPrivateKeys: bundle.encryptedPrivateKeys,
            keySalt: bundle.keySalt,
            recoverySrpSalt: recovery.recoverySrpSalt,
            recoverySrpVerifier: recovery.recoverySrpVerifier,
            recoveryEncryptedKeys: recovery.recoveryEncryptedKeys,
            recoveryKeySalt: recovery.recoveryKeySalt,
          }),
        });
        setPendingRecoveryKit({
          phrase: recovery.phrase,
          opkeyContent: recovery.opkeyContent,
          username: res.user.username,
          createdAt: recovery.createdAt,
        });
        setAuthUser(res.user, bundle.privateKeys);
        pushToast(`Welcome @${res.user.username} — Save your 12-word recovery kit!`, 'success');
      } else {
        const srpProof = await prepareSrpProof(cleanUser, password, apiFetch);
        const res = await apiFetch<{ M2: string; user: AuthSessionUser }>('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            username: cleanUser,
            A: srpProof.A,
            M1: srpProof.M1,
            srpSessionToken: srpProof.srpSessionToken,
          }),
        });
        if (res.M2.toLowerCase() !== srpProof.expectedM2.toLowerCase()) {
          throw new Error('Server mutual authentication failed');
        }
        const keys = await unlockPrivateKeys(
          password,
          res.user.keySalt,
          res.user.encryptedPrivateKeys
        );
        setAuthUser(res.user, keys);
        pushToast(`Signed in as @${res.user.username}`, 'success');
      }
      setPassword('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setLoading(false);
    }
  };

  if (needsKeyUnlock && user) {
    return (
      <div className="min-h-[100dvh] w-full flex items-center justify-center bg-[var(--tg-bg)] p-4">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-[400px] rounded-[26px] bg-[var(--tg-sidebar)] border border-[var(--tg-border)] tg-elevated-card p-6 sm:p-8"
        >
          <div className="flex flex-col items-center text-center mb-6">
            <div className="w-16 h-16 rounded-full bg-[#3390EC]/15 p-1 mb-4">
              <img
                src="/logo.png"
                alt="OutPostChat"
                className="w-full h-full rounded-full object-cover"
              />
            </div>
            <h1 className="text-xl font-bold tracking-tight">Enter Passcode</h1>
            <p className="text-xs text-[var(--tg-muted)] mt-1.5 leading-relaxed">
              Signed in as{' '}
              <span className="text-[var(--tg-accent)] font-semibold">@{user.username}</span>.
              Unlock your local X25519 + Ed25519 keys in memory.
            </p>
          </div>

          <form onSubmit={handleUnlockKeys} className="space-y-4">
            <div className="relative">
              <KeyRound className="w-4 h-4 text-[var(--tg-muted)] absolute left-3.5 top-3.5" />
              <input
                type={showPass ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Your vault password"
                autoFocus
                required
                className="w-full pl-10 pr-10 py-3 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
              />
              <button
                type="button"
                onClick={() => setShowPass((v) => !v)}
                className="absolute right-3 top-3.5 text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
              >
                {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            {error && (
              <div className="flex items-start gap-2 text-xs text-rose-500 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl p-3">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-sm font-semibold uppercase tracking-wide transition active:scale-[0.99] disabled:opacity-60 cursor-pointer"
            >
              {loading ? 'Deriving Argon2id Key...' : 'Unlock'}
            </button>

            <button
              type="button"
              onClick={handleLogoutInstead}
              className="w-full py-2 text-xs text-[var(--tg-accent)] hover:underline transition cursor-pointer"
            >
              Sign out &amp; switch account
            </button>
          </form>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="relative min-h-[100dvh] w-full flex flex-col items-center justify-center bg-[var(--tg-bg)] px-4 py-8 overflow-y-auto">
      {/* Top-Right Theme Toggle */}
      <button
        type="button"
        onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
        className="fixed top-4 right-4 z-20 p-2.5 rounded-full bg-[var(--tg-sidebar)] border border-[var(--tg-border)] text-[var(--tg-muted)] hover:text-[var(--tg-text)] shadow-sm transition cursor-pointer"
        title="Toggle Night Mode"
      >
        {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
      </button>

      {/* Ambient Radial Security Spotlight */}
      <div className="fixed inset-0 bg-[radial-gradient(ellipse_at_50%_-10%,rgba(75,163,250,0.20),transparent_58%)] pointer-events-none" />
      <div className="hidden sm:block fixed top-0 inset-x-0 h-52 bg-gradient-to-b from-[#3D6D9B]/20 dark:from-[#4BA3FA]/8 to-transparent pointer-events-none" />

      <div className="relative z-10 w-full max-w-[416px]">
        {systemState.broadcastBanner && (
          <div className="mb-3 px-4 py-2.5 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-accent)]/30 text-[var(--tg-accent)] text-xs text-center font-medium shadow">
            {systemState.broadcastBanner}
          </div>
        )}

        {systemState.maintenanceMode && (
          <div className="mb-3 px-4 py-2.5 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-500 dark:text-amber-300 text-xs text-center font-medium">
            Maintenance mode is active. Only authorized operator access is permitted.
          </div>
        )}

        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
          className="w-full rounded-[26px] bg-[var(--tg-sidebar)]/95 backdrop-blur-xl border border-[var(--tg-border)] tg-elevated-card p-6 sm:p-8"
        >
          <div className="flex flex-col items-center text-center mb-6">
            <div className="relative mb-4">
              <div className="w-20 h-20 rounded-full overflow-hidden shadow-lg ring-4 ring-[var(--tg-accent)]/15">
                <img src="/logo.png" alt="OutPostChat Logo" className="w-full h-full object-cover" />
              </div>
              <span className="absolute -bottom-1 -right-1 px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[9px] font-bold tracking-wider shadow">
                E2EE
              </span>
            </div>

            <h1 className="text-[22px] font-bold tracking-tight">OutPostChat</h1>
            <p className="text-xs text-[var(--tg-muted)] mt-1">
              Sign in or create an anonymous zero-knowledge account
            </p>
          </div>

          {/* Telegram Segmented Switcher */}
          <div className="relative grid grid-cols-2 p-1 rounded-xl bg-[var(--tg-surface)] mb-5 border border-[var(--tg-border)]">
            <button
              type="button"
              onClick={() => {
                setMode('signin');
                setError(null);
              }}
              className={`relative z-10 py-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                mode === 'signin'
                  ? 'text-white'
                  : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
              }`}
            >
              {mode === 'signin' && (
                <motion.span
                  layoutId="authTabPill"
                  transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                  className="absolute inset-0 rounded-lg bg-[var(--tg-accent)] shadow -z-10"
                />
              )}
              Sign In
            </button>
            <button
              type="button"
              disabled={!systemState.registrationOpen}
              onClick={() => {
                setMode('signup');
                setError(null);
              }}
              className={`relative z-10 py-2 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-40 ${
                mode === 'signup'
                  ? 'text-white'
                  : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
              }`}
            >
              {mode === 'signup' && (
                <motion.span
                  layoutId="authTabPill"
                  transition={{ type: 'spring', stiffness: 420, damping: 32 }}
                  className="absolute inset-0 rounded-lg bg-[var(--tg-accent)] shadow -z-10"
                />
              )}
              {systemState.registrationOpen ? 'Create Account' : 'Signups Closed'}
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-medium text-[var(--tg-muted)]">Username</label>
                {mode === 'signup' && (
                  <span className="text-[10px] font-medium text-amber-500 dark:text-amber-400">
                    Permanently locked
                  </span>
                )}
              </div>
              <div className="relative">
                <span className="absolute left-3.5 top-2.5 text-sm text-[var(--tg-muted)]">@</span>
                <input
                  type="text"
                  value={username}
                  onChange={(e) =>
                    setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))
                  }
                  placeholder="ghost_operator"
                  maxLength={24}
                  required
                  className="w-full pl-8 pr-4 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
                />
              </div>
            </div>

            {mode === 'signup' && (
              <div>
                <label className="block text-[11px] font-medium text-[var(--tg-muted)] mb-1">
                  Display Name
                </label>
                <div className="relative">
                  <UserCheck className="w-4 h-4 text-[var(--tg-muted)] absolute left-3.5 top-3" />
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Cipher Ghost"
                    maxLength={40}
                    required
                    className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="block text-[11px] font-medium text-[var(--tg-muted)] mb-1">
                Password <span className="text-[10px] opacity-80">(min 10 chars)</span>
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-[var(--tg-muted)] absolute left-3.5 top-3" />
                <input
                  type={showPass ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  minLength={10}
                  required
                  className="w-full pl-10 pr-10 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
                />
                <button
                  type="button"
                  onClick={() => setShowPass((v) => !v)}
                  className="absolute right-3 top-3 text-[var(--tg-muted)] hover:text-[var(--tg-text)] cursor-pointer"
                >
                  {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              {mode === 'signup' && password.length > 0 && (
                <div className="mt-2 flex items-center gap-2">
                  <div className="flex-1 h-1.5 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        password.length < 10
                          ? 'w-1/3 bg-rose-500'
                          : password.length < 14
                          ? 'w-2/3 bg-amber-400'
                          : 'w-full bg-emerald-500'
                      }`}
                    />
                  </div>
                  <span className="text-[10px] font-semibold text-[var(--tg-muted)]">
                    {password.length < 10
                      ? 'Too short'
                      : password.length < 14
                      ? 'Good'
                      : 'Strong'}
                  </span>
                </div>
              )}
            </div>

            {mode === 'recover' && (
              <div className="space-y-2 p-3 rounded-2xl bg-[var(--tg-surface)]/80 border border-[var(--tg-border)]">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] font-semibold text-[var(--tg-text)] flex items-center gap-1">
                    <KeyRound className="w-3.5 h-3.5 text-[var(--tg-accent)]" />
                    12-Word Recovery Phrase
                  </label>
                  <label className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--tg-accent)]/15 hover:bg-[var(--tg-accent)]/25 text-[var(--tg-accent)] text-[10.5px] font-semibold cursor-pointer">
                    <FileKey2 className="w-3 h-3" /> Import .opkey
                    <input
                      type="file"
                      accept=".opkey,application/json"
                      onChange={handleOpkeyUpload}
                      className="hidden"
                    />
                  </label>
                </div>
                <textarea
                  value={recoveryPhrase}
                  onChange={(e) => setRecoveryPhrase(e.target.value)}
                  placeholder="word1 word2 word3 ... word12"
                  rows={2}
                  required
                  className="w-full px-3 py-2 rounded-xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] text-xs font-mono resize-none focus:outline-none focus:border-[var(--tg-accent)]"
                />
                <p className="text-[10px] text-[var(--tg-muted)] leading-snug">
                  Enter a <strong>New Password</strong> in the password field above (min 10 chars) to re-encrypt your vault keys.
                </p>
              </div>
            )}

            {error && (
              <div className="flex items-start gap-2 text-xs text-rose-500 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl p-3">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-sm font-semibold transition active:scale-[0.99] flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer mt-2 shadow-[0_4px_14px_rgba(51,144,236,0.3)]"
            >
              {loading ? (
                <>
                  <Sparkles className="w-4 h-4 animate-spin" />
                  {mode === 'recover'
                    ? 'Verifying Recovery Phrase...'
                    : mode === 'signup'
                    ? 'Generating X25519 + Ed25519 Keys...'
                    : 'Unlocking Vault...'}
                </>
              ) : mode === 'recover' ? (
                'Recover Account & Set New Password'
              ) : mode === 'signup' ? (
                'Next — Create Encrypted Account'
              ) : (
                'Next — Unlock & Sign In'
              )}
            </button>

            <div className="text-center pt-1">
              {mode === 'recover' ? (
                <button
                  type="button"
                  onClick={() => {
                    setMode('signin');
                    setError(null);
                  }}
                  className="text-xs text-[var(--tg-accent)] hover:underline cursor-pointer"
                >
                  Back to Sign In
                </button>
              ) : mode === 'signin' ? (
                <button
                  type="button"
                  onClick={() => {
                    setMode('recover');
                    setError(null);
                  }}
                  className="text-xs text-[var(--tg-muted)] hover:text-[var(--tg-accent)] transition cursor-pointer"
                >
                  Forgot password? Recover with 12-word phrase or <span className="font-mono">.opkey</span>
                </button>
              ) : null}
            </div>
          </form>

          {/* Compact Bottom Security Strip */}
          <div className="grid grid-cols-3 gap-2 mt-6 pt-5 border-t border-[var(--tg-border)] text-center">
            <div className="flex flex-col items-center gap-1">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
              <span className="text-[10px] font-medium text-[var(--tg-muted)]">Zero-PII Auth</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <Flame className="w-4 h-4 text-amber-500" />
              <span className="text-[10px] font-medium text-[var(--tg-muted)]">36h Auto-Wipe</span>
            </div>
            <div className="flex flex-col items-center gap-1">
              <Phone className="w-4 h-4 text-[var(--tg-accent)]" />
              <span className="text-[10px] font-medium text-[var(--tg-muted)]">E2EE Calls</span>
            </div>
          </div>
        </motion.div>

        <AppDownloadLinks variant="auth" />
      </div>
    </div>
  );
};
