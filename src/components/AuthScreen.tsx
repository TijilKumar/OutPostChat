import React, { useState } from 'react';
import { motion } from 'framer-motion';
import {
  AlertCircle,
  Eye,
  EyeOff,
  Flame,
  KeyRound,
  Lock,
  Phone,
  ShieldCheck,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  generateUserKeyBundle,
  unlockPrivateKeys,
} from '../lib/crypto';
import { createSrpEnrollment, prepareSrpProof } from '../lib/srp';
import { useAppStore } from '../store/useAppStore';
import type { AuthSessionUser } from '../types';

export const AuthScreen: React.FC = () => {
  const user = useAppStore((s) => s.user);
  const needsKeyUnlock = useAppStore((s) => s.needsKeyUnlock);
  const systemState = useAppStore((s) => s.systemState);
  const setAuthUser = useAppStore((s) => s.setAuthUser);
  const setPrivateKeys = useAppStore((s) => s.setPrivateKeys);
  const resetSessionState = useAppStore((s) => s.resetSessionState);
  const pushToast = useAppStore((s) => s.pushToast);

  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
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
      if (mode === 'signup') {
        if (!displayName.trim()) {
          setError('Display name is required.');
          setLoading(false);
          return;
        }
        const [bundle, srp] = await Promise.all([
          generateUserKeyBundle(password),
          createSrpEnrollment(cleanUser, password),
        ]);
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
          }),
        });
        setAuthUser(res.user, bundle.privateKeys);
        pushToast(`Welcome @${res.user.username} — Zero-Knowledge keys active`, 'success');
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
      <div className="min-h-[100dvh] w-full flex items-center justify-center bg-[var(--tg-bg)] bg-[radial-gradient(ellipse_at_top,_rgba(78,164,246,0.18),_transparent_58%)] p-4">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="w-full max-w-md rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-[0_24px_70px_rgba(0,0,0,0.5)] p-6 sm:p-8"
        >
          <div className="flex flex-col items-center text-center mb-6">
            <img
              src="/logo.png"
              alt="OutPostChat"
              className="w-16 h-16 rounded-2xl shadow-lg ring-1 ring-white/15 mb-4 object-cover"
            />
            <h1 className="text-xl font-bold tracking-tight">Unlock Encrypted Vault</h1>
            <p className="text-xs text-[var(--tg-muted)] mt-1.5 leading-relaxed">
              Signed in as{' '}
              <span className="text-[var(--tg-accent)] font-semibold">@{user.username}</span>.
              Enter your password to decrypt your private keys in browser memory.
            </p>
          </div>

          <form onSubmit={handleUnlockKeys} className="space-y-4">
            <div className="relative">
              <KeyRound className="w-4 h-4 text-[var(--tg-muted)] absolute left-3.5 top-3.5" />
              <input
                type={showPass ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                autoFocus
                required
                className="w-full pl-10 pr-10 py-3 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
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
              <div className="flex items-start gap-2 text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl p-3">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{error}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 rounded-2xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-sm font-semibold shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] transition active:scale-[0.99] disabled:opacity-60 cursor-pointer"
            >
              {loading ? 'Deriving Argon2id Key...' : 'Unlock Keys'}
            </button>

            <button
              type="button"
              onClick={handleLogoutInstead}
              className="w-full py-2 text-xs text-[var(--tg-muted)] hover:text-[var(--tg-text)] transition cursor-pointer"
            >
              Sign out & switch account
            </button>
          </form>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] w-full flex flex-col items-center justify-center bg-[var(--tg-bg)] bg-[radial-gradient(circle_at_20%_15%,_rgba(78,164,246,0.16),_transparent_50%),radial-gradient(circle_at_85%_85%,_rgba(16,185,129,0.08),_transparent_50%)] p-4 overflow-y-auto">
      {systemState.broadcastBanner && (
        <div className="w-full max-w-md mb-3.5 px-4 py-2.5 rounded-2xl bg-sky-500/10 border border-sky-500/25 text-sky-300 text-xs text-center font-medium">
          {systemState.broadcastBanner}
        </div>
      )}

      {systemState.maintenanceMode && (
        <div className="w-full max-w-md mb-3.5 px-4 py-2.5 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs text-center font-medium">
          Maintenance mode is active. Only authorized operator access is permitted.
        </div>
      )}

      <motion.div
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-md rounded-[28px] bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-[0_28px_80px_rgba(0,0,0,0.48)] p-6 sm:p-8"
      >
        <div className="flex flex-col items-center text-center mb-6">
          <div className="relative mb-4">
            <div className="w-20 h-20 rounded-2xl overflow-hidden shadow-2xl ring-1 ring-white/15">
              <img src="/logo.png" alt="OutPostChat Logo" className="w-full h-full object-cover" />
            </div>
            <span className="absolute -bottom-1.5 -right-1.5 px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[9px] font-bold tracking-wider shadow">
              E2EE
            </span>
          </div>

          <h1 className="text-2xl font-bold tracking-tight">OutPostChat</h1>
          <p className="text-xs text-[var(--tg-muted)] mt-1">
            Zero-Knowledge Anonymous Messenger
          </p>
        </div>

        {/* Animated Segmented Switcher */}
        <div className="relative grid grid-cols-2 p-1 rounded-2xl bg-[var(--tg-surface)] mb-5 border border-[var(--tg-border)]">
          <button
            type="button"
            onClick={() => {
              setMode('signin');
              setError(null);
            }}
            className={`relative z-10 py-2.5 rounded-xl text-xs font-semibold transition cursor-pointer ${
              mode === 'signin' ? 'text-white' : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
            }`}
          >
            {mode === 'signin' && (
              <motion.span
                layoutId="authTabPill"
                transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                className="absolute inset-0 rounded-xl bg-[var(--tg-accent)] shadow -z-10"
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
            className={`relative z-10 py-2.5 rounded-xl text-xs font-semibold transition cursor-pointer disabled:opacity-40 ${
              mode === 'signup' ? 'text-white' : 'text-[var(--tg-muted)] hover:text-[var(--tg-text)]'
            }`}
          >
            {mode === 'signup' && (
              <motion.span
                layoutId="authTabPill"
                transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                className="absolute inset-0 rounded-xl bg-[var(--tg-accent)] shadow -z-10"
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
                <span className="text-[10px] font-medium text-amber-400">
                  Permanently locked
                </span>
              )}
            </div>
            <div className="relative">
              <span className="absolute left-3.5 top-3 text-sm text-[var(--tg-muted)]">@</span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                placeholder="ghost_operator"
                maxLength={24}
                required
                className="w-full pl-8 pr-4 py-2.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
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
                  className="w-full pl-10 pr-4 py-2.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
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
                className="w-full pl-10 pr-10 py-2.5 rounded-2xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-[16px] sm:text-sm focus:outline-none focus:border-[var(--tg-accent)] transition"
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
                <div className="flex-1 h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      password.length < 10
                        ? 'w-1/3 bg-rose-500'
                        : password.length < 14
                        ? 'w-2/3 bg-amber-400'
                        : 'w-full bg-emerald-400'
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

          {error && (
            <div className="flex items-start gap-2 text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-xl p-3">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 rounded-2xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] text-white text-sm font-semibold shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] transition active:scale-[0.99] flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer mt-2"
          >
            {loading ? (
              <>
                <Sparkles className="w-4 h-4 animate-spin" />
                {mode === 'signup' ? 'Generating X25519 + Ed25519 Keys...' : 'Unlocking Vault...'}
              </>
            ) : mode === 'signup' ? (
              'Generate Keys & Join Anonymously'
            ) : (
              'Sign In & Decrypt Keys'
            )}
          </button>
        </form>

        {/* Compact Bottom Security Strip */}
        <div className="grid grid-cols-3 gap-2 mt-6 pt-5 border-t border-[var(--tg-border)] text-center">
          <div className="flex flex-col items-center gap-1">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            <span className="text-[10px] font-medium text-[var(--tg-muted)]">Zero-PII Auth</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <Flame className="w-4 h-4 text-amber-400" />
            <span className="text-[10px] font-medium text-[var(--tg-muted)]">36h Auto-Wipe</span>
          </div>
          <div className="flex flex-col items-center gap-1">
            <Phone className="w-4 h-4 text-sky-400" />
            <span className="text-[10px] font-medium text-[var(--tg-muted)]">E2EE Calls</span>
          </div>
        </div>
      </motion.div>
    </div>
  );
};
