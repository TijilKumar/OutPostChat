import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  BadgeCheck,
  Ban,
  Cpu,
  Database,
  HardDrive,
  Lock,
  LogOut,
  Megaphone,
  RefreshCw,
  Search,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { prepareSrpProof } from '../lib/srp';
import { useAppStore } from '../store/useAppStore';
import { VerifiedBadge } from './VerifiedBadge';

interface AdminTelemetryResponse {
  telemetry: {
    totalUsers: number;
    activeSessions: number;
    totalEncryptedMessages: number;
    totalStorageBytes: number;
    runtimeHealth: {
      rssMb: number;
      heapUsedMb: number;
      heapTotalMb: number;
      uptimeSec: number;
      cpuLoad1m: number;
      nodeVersion: string;
      totpEnabled: boolean;
    };
    rateLimit: {
      redisConfigured: boolean;
      blockedCount: number;
      recentBlocked: Array<{ bucket: string; ts: number }>;
    };
    retention?: {
      maxRetentionHours: number;
      purgedMessages: number;
      purgedConversations: number;
      lastRunAt: string;
    };
  };
  settings: {
    maintenanceMode: boolean;
    registrationOpen: boolean;
    broadcastBanner: string;
  };
  users: Array<{
    id: string;
    username: string;
    displayName: string;
    role: string;
    isBanned: boolean;
    isVerified?: boolean;
    banReason: string | null;
    storageBytesUsed: number;
    lastSeenAt: string;
    createdAt: string;
  }>;
  groups?: Array<{
    id: string;
    username: string;
    name: string;
    isVerified?: boolean;
    createdAt: string;
  }>;
  bans: Array<{
    id: string;
    kind: string;
    value: string;
    reason: string;
    createdAt: string;
  }>;
  auditLogs: Array<{
    id: string;
    action: string;
    targetUsername: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const AdminDashboard: React.FC<{ onExit: () => void }> = ({ onExit }) => {
  const user = useAppStore((s) => s.user);
  const pushToast = useAppStore((s) => s.pushToast);
  const setSystemState = useAppStore((s) => s.setSystemState);

  const [data, setData] = useState<AdminTelemetryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [bannerDraft, setBannerDraft] = useState('');
  const [botAnnouncementDraft, setBotAnnouncementDraft] = useState('');
  const [badgeUsernameInput, setBadgeUsernameInput] = useState('');
  const [ipHashInput, setIpHashInput] = useState('');

  // Re-auth modal state for sensitive admin actions
  const [pendingAction, setPendingAction] = useState<{
    label: string;
    payload: Record<string, unknown>;
  } | null>(null);
  const [reauthPassword, setReauthPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [executing, setExecuting] = useState(false);

  const loadTelemetry = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<AdminTelemetryResponse>(
        `/api/admin/telemetry?q=${encodeURIComponent(search.trim())}`
      );
      setData(res);
      setBannerDraft(res.settings.broadcastBanner);
      setSystemState(res.settings);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Telemetry load failed', 'danger');
    } finally {
      setLoading(false);
    }
  }, [search, pushToast, setSystemState]);

  useEffect(() => {
    void loadTelemetry();
  }, [loadTelemetry]);

  // Extra defense-in-depth client guard
  if (!user || user.username !== 'blaze' || user.role !== 'SUPER_ADMIN') {
    return (
      <div className="h-screen w-full flex flex-col items-center justify-center bg-[var(--tg-bg)] text-center p-6">
        <h1 className="text-4xl font-bold mb-2">404</h1>
        <p className="text-sm text-[var(--tg-muted)] mb-4">Page not found</p>
        <button
          type="button"
          onClick={onExit}
          className="px-4 py-2 rounded-xl bg-[var(--tg-accent)] text-white text-xs font-semibold cursor-pointer"
        >
          Return to OutPostChat
        </button>
      </div>
    );
  }

  const executePendingAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingAction) return;
    setExecuting(true);
    try {
      const srpProof = await prepareSrpProof('blaze', reauthPassword, apiFetch);
      await apiFetch('/api/admin/action', {
        method: 'POST',
        body: JSON.stringify({
          ...pendingAction.payload,
          reauthSrp: {
            A: srpProof.A,
            M1: srpProof.M1,
            srpSessionToken: srpProof.srpSessionToken,
          },
          totpCode: totpCode.trim() || undefined,
        }),
      });
      pushToast(`Executed: ${pendingAction.label}`, 'success');
      setPendingAction(null);
      setReauthPassword('');
      setTotpCode('');
      setBotAnnouncementDraft('');
      setBadgeUsernameInput('');
      await loadTelemetry();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Admin action failed', 'danger');
    } finally {
      setExecuting(false);
    }
  };

  return (
    <div className="h-screen w-full overflow-y-auto tg-scroll bg-[var(--tg-bg)] text-[var(--tg-text)] p-4 sm:p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[var(--tg-border)]">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onExit}
              className="p-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
            <div>
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-5 h-5 text-amber-400" />
                <h1 className="text-lg font-bold">Blaze Command Center</h1>
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 text-[10px] font-semibold">
                  ZERO-KNOWLEDGE COMPLIANT
                </span>
              </div>
              <p className="text-xs text-[var(--tg-muted)]">
                Exclusive operator telemetry & abuse controls for @blaze. User ciphertexts are never accessible.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void loadTelemetry()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {data && (
          <>
            {/* Telemetry Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-4 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)]">
                <div className="flex items-center justify-between text-xs text-[var(--tg-muted)] mb-1">
                  <span>Registered Users</span>
                  <Users className="w-4 h-4 text-sky-400" />
                </div>
                <div className="text-2xl font-bold">{data.telemetry.totalUsers}</div>
                <div className="text-[11px] text-emerald-400 mt-1">
                  {data.telemetry.activeSessions} active sessions
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)]">
                <div className="flex items-center justify-between text-xs text-[var(--tg-muted)] mb-1">
                  <span>Ciphertext Payloads</span>
                  <Database className="w-4 h-4 text-violet-400" />
                </div>
                <div className="text-2xl font-bold">{data.telemetry.totalEncryptedMessages}</div>
                <div className="text-[11px] text-amber-400 mt-1">
                  Auto-wipe: {data.telemetry.retention?.maxRetentionHours ?? 36}h • Purged:{' '}
                  {data.telemetry.retention?.purgedMessages ?? 0}
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)]">
                <div className="flex items-center justify-between text-xs text-[var(--tg-muted)] mb-1">
                  <span>Encrypted Storage</span>
                  <HardDrive className="w-4 h-4 text-emerald-400" />
                </div>
                <div className="text-2xl font-bold">
                  {formatBytes(data.telemetry.totalStorageBytes)}
                </div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-1">Zero-knowledge media bucket</div>
              </div>

              <div className="p-4 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)]">
                <div className="flex items-center justify-between text-xs text-[var(--tg-muted)] mb-1">
                  <span>Server Health</span>
                  <Cpu className="w-4 h-4 text-amber-400" />
                </div>
                <div className="text-2xl font-bold">{data.telemetry.runtimeHealth.heapUsedMb} MB</div>
                <div className="text-[11px] text-[var(--tg-muted)] mt-1">
                  RSS {data.telemetry.runtimeHealth.rssMb} MB • RL blocks: {data.telemetry.rateLimit.blockedCount}
                </div>
              </div>
            </div>

            {/* System Controls */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="p-5 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] space-y-4">
                <h2 className="text-sm font-bold flex items-center gap-2">
                  <Activity className="w-4 h-4 text-[var(--tg-accent)]" />
                  Global System Switches
                </h2>

                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--tg-surface)]">
                  <div>
                    <div className="text-xs font-semibold">Maintenance Mode</div>
                    <div className="text-[11px] text-[var(--tg-muted)]">
                      Locks out non-admin logins & signups
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setPendingAction({
                        label: data.settings.maintenanceMode
                          ? 'Disable Maintenance Mode'
                          : 'Enable Maintenance Mode',
                        payload: {
                          action: 'update_settings',
                          maintenanceMode: !data.settings.maintenanceMode,
                        },
                      })
                    }
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                      data.settings.maintenanceMode
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-600/40 text-slate-200'
                    }`}
                  >
                    {data.settings.maintenanceMode ? 'ACTIVE' : 'OFF'}
                  </button>
                </div>

                <div className="flex items-center justify-between p-3 rounded-xl bg-[var(--tg-surface)]">
                  <div>
                    <div className="text-xs font-semibold">Public Registrations</div>
                    <div className="text-[11px] text-[var(--tg-muted)]">
                      Allow new anonymous accounts to register
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setPendingAction({
                        label: data.settings.registrationOpen
                          ? 'Close Registrations'
                          : 'Open Registrations',
                        payload: {
                          action: 'update_settings',
                          registrationOpen: !data.settings.registrationOpen,
                        },
                      })
                    }
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                      data.settings.registrationOpen
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-rose-500/20 text-rose-300'
                    }`}
                  >
                    {data.settings.registrationOpen ? 'OPEN' : 'CLOSED'}
                  </button>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-semibold flex items-center gap-1.5">
                    <Megaphone className="w-3.5 h-3.5 text-sky-400" /> Official OutPostChat Bot Announcement
                  </label>
                  <textarea
                    value={botAnnouncementDraft}
                    onChange={(e) => setBotAnnouncementDraft(e.target.value)}
                    placeholder="Write an official announcement — delivered via @outpostchat bot + Web Push to all users..."
                    rows={2}
                    maxLength={1000}
                    className="w-full px-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs resize-none focus:outline-none"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!botAnnouncementDraft.trim()}
                      onClick={() =>
                        setPendingAction({
                          label: 'Send Official @outpostchat Bot Announcement',
                          payload: {
                            action: 'send_bot_announcement',
                            text: botAnnouncementDraft.trim(),
                          },
                        })
                      }
                      className="px-4 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-semibold cursor-pointer disabled:opacity-40"
                    >
                      Send via OutPostChat Bot
                    </button>
                  </div>
                </div>

                <div className="space-y-2 pt-2 border-t border-[var(--tg-border)]">
                  <label className="text-xs font-semibold flex items-center gap-1.5">
                    <Megaphone className="w-3.5 h-3.5 text-amber-400" /> Top System Banner (optional)
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={bannerDraft}
                      onChange={(e) => setBannerDraft(e.target.value)}
                      placeholder="System announcement (empty to clear)..."
                      maxLength={280}
                      className="flex-1 px-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setPendingAction({
                          label: 'Update Global Broadcast Banner',
                          payload: {
                            action: 'update_settings',
                            broadcastBanner: bannerDraft.trim(),
                          },
                        })
                      }
                      className="px-4 py-2 rounded-xl bg-[var(--tg-accent)] text-white text-xs font-semibold cursor-pointer"
                    >
                      Publish
                    </button>
                  </div>
                </div>
              </div>

              {/* IP Hash Ban Control & Blue Tick Verification */}
              <div className="p-5 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] space-y-4">
                <div className="space-y-3 pb-4 border-b border-[var(--tg-border)]">
                  <h2 className="text-sm font-bold flex items-center gap-2">
                    <BadgeCheck className="w-4 h-4 text-[#4EA4F6]" />
                    Blue Tick Verification (Users &amp; Groups)
                  </h2>
                  <p className="text-[11px] text-[var(--tg-muted)]">
                    Enter any user or group <span className="font-mono text-[var(--tg-accent)]">@username</span> to grant or revoke the verified blue tick badge.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <input
                      type="text"
                      value={badgeUsernameInput}
                      onChange={(e) => setBadgeUsernameInput(e.target.value)}
                      placeholder="@username or @group_handle..."
                      maxLength={25}
                      className="flex-1 min-w-[160px] px-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none focus:border-[#4EA4F6]"
                    />
                    <button
                      type="button"
                      disabled={badgeUsernameInput.trim().replace(/^@/, '').length < 3}
                      onClick={() => {
                        const clean = badgeUsernameInput.trim().toLowerCase().replace(/^@/, '');
                        setPendingAction({
                          label: `Grant Blue Tick to @${clean}`,
                          payload: { action: 'set_verified_badge', targetUsername: clean, verified: true },
                        });
                      }}
                      className="px-3.5 py-2 rounded-xl bg-[#3390EC] hover:bg-[#2481DD] text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Give Blue Tick
                    </button>
                    <button
                      type="button"
                      disabled={badgeUsernameInput.trim().replace(/^@/, '').length < 3}
                      onClick={() => {
                        const clean = badgeUsernameInput.trim().toLowerCase().replace(/^@/, '');
                        setPendingAction({
                          label: `Remove Blue Tick from @${clean}`,
                          payload: { action: 'set_verified_badge', targetUsername: clean, verified: false },
                        });
                      }}
                      className="px-3 py-2 rounded-xl bg-[var(--tg-surface)] hover:bg-rose-500/20 text-rose-400 text-xs font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Revoke
                    </button>
                  </div>
                </div>

                <h2 className="text-sm font-bold flex items-center gap-2">
                  <Ban className="w-4 h-4 text-rose-400" />
                  Abuse &amp; IP Hash Ban List
                </h2>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={ipHashInput}
                    onChange={(e) => setIpHashInput(e.target.value)}
                    placeholder="Enter SHA/HMAC IP hash to block..."
                    className="flex-1 px-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs font-mono focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={ipHashInput.trim().length < 16}
                    onClick={() => {
                      setPendingAction({
                        label: `Ban IP Hash ${ipHashInput.slice(0, 12)}...`,
                        payload: { action: 'ban_ip_hash', ipHash: ipHashInput.trim() },
                      });
                      setIpHashInput('');
                    }}
                    className="px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
                  >
                    Block IP
                  </button>
                </div>

                <div className="max-h-40 overflow-y-auto tg-scroll space-y-1.5">
                  {data.bans.length === 0 ? (
                    <div className="text-xs text-[var(--tg-muted)] py-4 text-center">
                      No active IP/device/identifier bans
                    </div>
                  ) : (
                    data.bans.map((b) => (
                      <div
                        key={b.id}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--tg-surface)] text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <span className="font-mono text-rose-300 truncate block">
                            {b.kind}: {b.value}
                          </span>
                          <span className="text-[10px] text-[var(--tg-muted)] truncate block">{b.reason}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setPendingAction({
                              label: 'Remove Ban Entry',
                              payload: { action: 'unban_identifier', banId: b.id },
                            })
                          }
                          className="text-[11px] text-sky-400 hover:underline cursor-pointer"
                        >
                          Unban
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* User Management Table */}
            <div className="p-5 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="text-sm font-bold">User Metadata Directory (Zero-Knowledge)</h2>
                <div className="relative w-64">
                  <Search className="w-3.5 h-3.5 text-[var(--tg-muted)] absolute left-3 top-2.5" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter by @username..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none"
                  />
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-[var(--tg-muted)] border-b border-[var(--tg-border)]">
                      <th className="py-2 pr-3">Username</th>
                      <th className="py-2 pr-3">Joined</th>
                      <th className="py-2 pr-3">Storage</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--tg-border)]">
                    {data.users.map((u) => (
                      <tr key={u.id}>
                        <td className="py-2.5 pr-3 font-medium">
                          <span className="inline-flex items-center gap-1">
                            <span>@{u.username}</span>
                            <VerifiedBadge
                              user={{
                                username: u.username,
                                role: u.role === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'USER',
                                isVerified: u.isVerified,
                              }}
                            />
                            {u.role === 'SUPER_ADMIN' && (
                              <span className="ml-1 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px]">
                                SUPER_ADMIN
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 text-[var(--tg-muted)]">
                          {new Date(u.createdAt).toLocaleDateString()}
                        </td>
                        <td className="py-2.5 pr-3">{formatBytes(u.storageBytesUsed)}</td>
                        <td className="py-2.5 pr-3">
                          {u.isBanned ? (
                            <span className="text-rose-400 font-semibold">Banned</span>
                          ) : (
                            <span className="text-emerald-400">Active</span>
                          )}
                        </td>
                        <td className="py-2.5 text-right space-x-2">
                          <button
                            type="button"
                            onClick={() =>
                              setPendingAction({
                                label: `Force logout @${u.username}`,
                                payload: { action: 'force_logout', targetUsername: u.username },
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--tg-surface)] hover:bg-amber-500/20 text-amber-300 cursor-pointer"
                          >
                            <LogOut className="w-3 h-3" /> Kick
                          </button>
                          {u.username !== 'blaze' && (
                            <button
                              type="button"
                              onClick={() =>
                                setPendingAction({
                                  label: u.isVerified
                                    ? `Remove Blue Tick from @${u.username}`
                                    : `Give Blue Tick to @${u.username}`,
                                  payload: {
                                    action: 'set_verified_badge',
                                    targetUsername: u.username,
                                    verified: !u.isVerified,
                                  },
                                })
                              }
                              className={`px-2.5 py-1 rounded-lg cursor-pointer ${
                                u.isVerified
                                  ? 'bg-[#3390EC]/20 text-sky-300'
                                  : 'bg-[var(--tg-surface)] hover:bg-[#3390EC]/20 text-sky-400'
                              }`}
                            >
                              {u.isVerified ? 'Unverify' : 'Blue Tick'}
                            </button>
                          )}
                          {u.username !== 'blaze' && (
                            <button
                              type="button"
                              onClick={() =>
                                setPendingAction({
                                  label: u.isBanned ? `Unban @${u.username}` : `Ban @${u.username}`,
                                  payload: {
                                    action: u.isBanned ? 'unban_user' : 'ban_user',
                                    targetUsername: u.username,
                                    reason: 'Admin enforcement',
                                  },
                                })
                              }
                              className={`px-2.5 py-1 rounded-lg cursor-pointer ${
                                u.isBanned
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {u.isBanned ? 'Unban' : 'Ban'}
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {(data.groups?.length ?? 0) > 0 && (
                <div className="pt-4 border-t border-[var(--tg-border)] space-y-2">
                  <h3 className="text-xs font-bold text-[var(--tg-muted)] uppercase tracking-wider">
                    Encrypted Groups ({data.groups!.length})
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {data.groups!.map((g) => (
                      <div
                        key={g.id}
                        className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--tg-surface)] text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold truncate flex items-center gap-1">
                            <span className="truncate">{g.name}</span>
                            <VerifiedBadge user={{ username: g.username, isVerified: g.isVerified }} />
                          </div>
                          <div className="text-[10px] text-[var(--tg-muted)] truncate">@{g.username}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setPendingAction({
                              label: g.isVerified
                                ? `Remove Blue Tick from group @${g.username}`
                                : `Give Blue Tick to group @${g.username}`,
                              payload: {
                                action: 'set_verified_badge',
                                targetUsername: g.username,
                                verified: !g.isVerified,
                              },
                            })
                          }
                          className={`px-2.5 py-1 rounded-lg cursor-pointer shrink-0 ${
                            g.isVerified
                              ? 'bg-[#3390EC]/20 text-sky-300'
                              : 'bg-[var(--tg-sidebar)] hover:bg-[#3390EC]/20 text-sky-400'
                          }`}
                        >
                          {g.isVerified ? 'Unverify' : 'Blue Tick'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Immutable Audit Log */}
            <div className="p-5 rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] space-y-3">
              <h2 className="text-sm font-bold flex items-center gap-2">
                <Lock className="w-4 h-4 text-emerald-400" />
                Immutable Admin Audit Log
              </h2>
              <div className="max-h-56 overflow-y-auto tg-scroll space-y-1.5">
                {data.auditLogs.length === 0 ? (
                  <div className="text-xs text-[var(--tg-muted)] py-4 text-center">
                    No admin actions recorded yet
                  </div>
                ) : (
                  data.auditLogs.map((log) => (
                    <div
                      key={log.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--tg-surface)] text-xs"
                    >
                      <div>
                        <span className="font-mono font-semibold text-[var(--tg-accent)]">
                          {log.action}
                        </span>
                        {log.targetUsername && (
                          <span className="ml-2 text-[var(--tg-text)]">@{log.targetUsername}</span>
                        )}
                      </div>
                      <span className="text-[10px] text-[var(--tg-muted)]">
                        {new Date(log.createdAt).toLocaleString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Re-Authentication Modal */}
      {pendingAction && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={executePendingAction}
            className="w-full max-w-sm rounded-2xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-6 space-y-4"
          >
            <div className="flex items-center gap-2 text-amber-400 font-bold text-sm">
              <ShieldAlert className="w-4 h-4" />
              Confirm Privileged Action
            </div>
            <p className="text-xs text-[var(--tg-muted)]">
              Action: <span className="text-[var(--tg-text)] font-semibold">{pendingAction.label}</span>
            </p>
            <input
              type="password"
              value={reauthPassword}
              onChange={(e) => setReauthPassword(e.target.value)}
              placeholder="Re-enter blaze password"
              autoFocus
              required
              className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none focus:border-[var(--tg-accent)]"
            />
            {data?.telemetry.runtimeHealth.totpEnabled && (
              <input
                type="text"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                placeholder="6-digit TOTP 2FA code"
                maxLength={6}
                required
                className="w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs font-mono focus:outline-none focus:border-[var(--tg-accent)]"
              />
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPendingAction(null);
                  setReauthPassword('');
                  setTotpCode('');
                }}
                className="px-3.5 py-2 rounded-xl text-xs hover:bg-[var(--tg-surface)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={executing}
                className="px-4 py-2 rounded-xl bg-amber-500 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {executing ? 'Verifying...' : 'Authorize & Log'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
