import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Camera,
  Check,
  Lock,
  LogOut,
  Search,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import {
  encryptGroupKeyForMember,
  generateRawGroupKey,
  importGroupAesKey,
  stripImageMetadata,
} from '../lib/crypto';
import { useAppStore } from '../store/useAppStore';
import type { ConversationSummary, GroupMemberSummary, PublicUser } from '../types';
import { Avatar } from './Avatar';
import { VerifiedBadge } from './VerifiedBadge';

export const CreateGroupModal: React.FC<{
  onClose: () => void;
  onCreated: (conv: ConversationSummary) => void;
}> = ({ onClose, onCreated }) => {
  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const setConversationKey = useAppStore((s) => s.setConversationKey);
  const setRawGroupKey = useAppStore((s) => s.setRawGroupKey);
  const pushToast = useAppStore((s) => s.pushToast);

  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [bio, setBio] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PublicUser[]>([]);
  const [selected, setSelected] = useState<PublicUser[]>([]);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    const q = query.trim().toLowerCase().replace(/^@/, '');
    if (!q) {
      setResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await apiFetch<{ users: PublicUser[] }>(
          `/api/users/search?q=${encodeURIComponent(q)}`
        );
        setResults(res.users ?? []);
      } catch {
        setResults([]);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  if (!user || !privateKeys) return null;

  const handleAvatarPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { blob } = await stripImageMetadata(file, 360, 0.85);
      const reader = new FileReader();
      reader.onload = () => setAvatarUrl(String(reader.result));
      reader.readAsDataURL(blob);
    } catch {
      pushToast('Could not process image', 'danger');
    }
  };

  const toggleMember = (u: PublicUser) => {
    setSelected((prev) =>
      prev.some((x) => x.id === u.id) ? prev.filter((x) => x.id !== u.id) : [...prev, u]
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    const cleanUsername = username.trim().toLowerCase().replace(/^@/, '');
    if (!cleanName) {
      pushToast('Enter a group name', 'warning');
      return;
    }
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      pushToast('Group @username must be 3-24 lowercase letters, numbers, or _', 'warning');
      return;
    }

    setCreating(true);
    try {
      const groupId = crypto.randomUUID();
      const rawGroupKey = generateRawGroupKey();
      const participants = [user, ...selected];

      const wrappedMembers = await Promise.all(
        participants.map(async (member) => ({
          userId: member.id,
          encryptedGroupKey: await encryptGroupKeyForMember({
            myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
            mySigningPrivateKeyBase64: privateKeys.signingPrivateKey,
            memberIdentityPublicKeyBase64: member.identityPublicKey,
            groupId,
            rawGroupKeyBase64: rawGroupKey,
          }),
        }))
      );

      const res = await apiFetch<{ conversation: ConversationSummary }>('/api/groups', {
        method: 'POST',
        body: JSON.stringify({
          id: groupId,
          name: cleanName,
          username: cleanUsername,
          bio: bio.trim(),
          avatarUrl,
          members: wrappedMembers,
        }),
      });

      const aesKey = await importGroupAesKey(rawGroupKey);
      setRawGroupKey(groupId, rawGroupKey);
      setConversationKey(groupId, aesKey);
      upsertConversation(res.conversation);
      pushToast(`Group @${cleanUsername} created`, 'success');
      onCreated(res.conversation);
      onClose();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed to create group', 'danger');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto tg-scroll rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-5 sm:p-6"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-base font-bold flex items-center gap-2">
            <Users className="w-4 h-4 text-[var(--tg-accent)]" /> New E2EE Group
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[var(--tg-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleCreate} className="space-y-4">
          <div className="flex flex-col items-center gap-1.5">
            <label className="relative cursor-pointer group">
              <Avatar
                username={username || 'grp'}
                displayName={name || 'New Group'}
                avatarUrl={avatarUrl}
                size="xl"
              />
              <span className="absolute bottom-0 right-0 w-7 h-7 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shadow-lg group-hover:scale-105 transition">
                <Camera className="w-3.5 h-3.5" />
              </span>
              <input
                type="file"
                accept="image/*"
                onChange={handleAvatarPick}
                className="hidden"
              />
            </label>
            <span className="text-[11px] text-[var(--tg-muted)]">
              Tap to set group photo (EXIF stripped)
            </span>
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">Group Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Cyber Ops Squad"
              maxLength={60}
              required
              className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">
              Group Username <span className="text-emerald-500">(changeable anytime)</span>
            </label>
            <div className="relative mt-1">
              <span className="absolute left-3.5 top-2.5 text-sm text-[var(--tg-muted)]">@</span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                placeholder="cyber_ops"
                maxLength={24}
                required
                className="w-full pl-8 pr-3.5 py-2.5 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm focus:outline-none focus:border-[var(--tg-accent)]"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">Group Bio</label>
            <textarea
              rows={2}
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              placeholder="About this group..."
              maxLength={200}
              className="mt-1 w-full px-3.5 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm resize-none focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">
              Add Members ({selected.length} selected)
            </label>
            {selected.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-1.5 mb-2">
                {selected.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => toggleMember(m)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[var(--tg-accent)]/15 text-[var(--tg-accent)] text-xs font-medium cursor-pointer"
                  >
                    @{m.username} <X className="w-3 h-3" />
                  </button>
                ))}
              </div>
            )}
            <div className="relative mt-1">
              <Search className="w-3.5 h-3.5 text-[var(--tg-muted)] absolute left-3 top-3" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search @username to add..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none focus:border-[var(--tg-accent)]"
              />
            </div>
            {results.length > 0 && (
              <div className="mt-1.5 max-h-36 overflow-y-auto tg-scroll rounded-xl border border-[var(--tg-border)] bg-[var(--tg-bg)] divide-y divide-[var(--tg-border)]">
                {results.map((u) => {
                  const isPicked = selected.some((x) => x.id === u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleMember(u)}
                      className="w-full flex items-center justify-between px-3 py-2 hover:bg-[var(--tg-surface)] text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Avatar
                          username={u.username}
                          displayName={u.displayName}
                          avatarUrl={u.avatarUrl}
                          size="xs"
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold truncate">{u.displayName}</div>
                          <div className="text-[11px] text-[var(--tg-muted)]">@{u.username}</div>
                        </div>
                      </div>
                      {isPicked && <Check className="w-4 h-4 text-[var(--tg-accent)] shrink-0" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={creating}
            className="w-full py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] disabled:opacity-50 text-white text-sm font-semibold cursor-pointer transition"
          >
            {creating ? 'Encrypting Group Keys...' : 'Create Encrypted Group'}
          </button>
        </form>
      </motion.div>
    </div>
  );
};

export const EditGroupModal: React.FC<{
  conversation: ConversationSummary;
  ensureConversationKey: (convId: string, peer: PublicUser) => Promise<CryptoKey | null>;
  broadcastGroupUpdate: (
    convId: string,
    patch: { name?: string; username?: string; bio?: string; avatarUrl?: string | null }
  ) => void;
  onClose: () => void;
}> = ({ conversation, ensureConversationKey, broadcastGroupUpdate, onClose }) => {
  const user = useAppStore((s) => s.user);
  const privateKeys = useAppStore((s) => s.privateKeys);
  const upsertConversation = useAppStore((s) => s.upsertConversation);
  const setConversations = useAppStore((s) => s.setConversations);
  const setActiveConversationId = useAppStore((s) => s.setActiveConversationId);
  const pushToast = useAppStore((s) => s.pushToast);

  const isAdmin = conversation.groupRole === 'owner' || conversation.groupRole === 'admin';
  const isOwner = conversation.groupRole === 'owner';

  const [name, setName] = useState(conversation.peer.displayName);
  const [username, setUsername] = useState(conversation.peer.username);
  const [bio, setBio] = useState(conversation.peer.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(conversation.peer.avatarUrl ?? null);
  const [saving, setSaving] = useState(false);
  const [addQuery, setAddQuery] = useState('');
  const [addResults, setAddResults] = useState<PublicUser[]>([]);
  const [addingId, setAddingId] = useState<string | null>(null);

  useEffect(() => {
    const q = addQuery.trim().toLowerCase().replace(/^@/, '');
    if (!q || !isAdmin) {
      setAddResults([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const res = await apiFetch<{ users: PublicUser[] }>(
          `/api/users/search?q=${encodeURIComponent(q)}`
        );
        const existingIds = new Set((conversation.members ?? []).map((m) => m.id));
        setAddResults((res.users ?? []).filter((u) => !existingIds.has(u.id)));
      } catch {
        setAddResults([]);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [addQuery, isAdmin, conversation.members]);

  if (!user || !privateKeys) return null;

  const handleAvatarPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { blob } = await stripImageMetadata(file, 360, 0.85);
      const reader = new FileReader();
      reader.onload = () => setAvatarUrl(String(reader.result));
      reader.readAsDataURL(blob);
    } catch {
      pushToast('Could not process photo', 'danger');
    }
  };

  const handleSaveInfo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAdmin) return;
    const cleanName = name.trim();
    const cleanUsername = username.trim().toLowerCase().replace(/^@/, '');
    if (!cleanName) return;
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      pushToast('Group @username must be 3-24 lowercase letters, numbers, or _', 'warning');
      return;
    }

    setSaving(true);
    try {
      const res = await apiFetch<{
        group: {
          id: string;
          username: string;
          name: string;
          bio: string;
          avatarUrl: string | null;
          disappearingSeconds: number;
        };
      }>(`/api/groups/${conversation.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'update_info',
          name: cleanName,
          username: cleanUsername,
          bio: bio.trim(),
          avatarUrl,
        }),
      });

      upsertConversation({
        ...conversation,
        peer: {
          ...conversation.peer,
          displayName: res.group.name,
          username: res.group.username,
          bio: res.group.bio,
          avatarUrl: res.group.avatarUrl,
        },
      });
      broadcastGroupUpdate(conversation.id, {
        name: res.group.name,
        username: res.group.username,
        bio: res.group.bio,
        avatarUrl: res.group.avatarUrl,
      });
      pushToast('Group updated', 'success');
      onClose();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Update failed', 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleAddMember = async (target: PublicUser) => {
    setAddingId(target.id);
    try {
      await ensureConversationKey(conversation.id, conversation.peer);
      const rawKey = useAppStore.getState().rawGroupKeys[conversation.id];
      if (!rawKey) {
        throw new Error('Group key is not unlocked yet');
      }
      const wrapped = await encryptGroupKeyForMember({
        myIdentityPrivateKeyBase64: privateKeys.identityPrivateKey,
        mySigningPrivateKeyBase64: privateKeys.signingPrivateKey,
        memberIdentityPublicKeyBase64: target.identityPublicKey,
        groupId: conversation.id,
        rawGroupKeyBase64: rawKey,
      });
      const res = await apiFetch<{ addedMembers: GroupMemberSummary[] }>(
        `/api/groups/${conversation.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            action: 'add_members',
            members: [{ userId: target.id, encryptedGroupKey: wrapped }],
          }),
        }
      );
      const nextMembers = [...(conversation.members ?? []), ...(res.addedMembers ?? [])];
      upsertConversation({
        ...conversation,
        members: nextMembers,
        memberCount: nextMembers.length,
      });
      setAddQuery('');
      setAddResults([]);
      pushToast(`Added @${target.username}`, 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not add member', 'danger');
    } finally {
      setAddingId(null);
    }
  };

  const handleRemoveMember = async (memberId: string, memberUsername: string) => {
    try {
      await apiFetch(`/api/groups/${conversation.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'remove_member', userId: memberId }),
      });
      const nextMembers = (conversation.members ?? []).filter((m) => m.id !== memberId);
      upsertConversation({
        ...conversation,
        members: nextMembers,
        memberCount: nextMembers.length,
      });
      pushToast(`Removed @${memberUsername}`, 'info');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Could not remove member', 'danger');
    }
  };

  const handleLeaveOrDelete = async (isDelete: boolean) => {
    try {
      if (isDelete) {
        await apiFetch(`/api/groups/${conversation.id}`, { method: 'DELETE' });
      } else {
        await apiFetch(`/api/groups/${conversation.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ action: 'leave' }),
        });
      }
      const remaining = useAppStore
        .getState()
        .conversations.filter((c) => c.id !== conversation.id);
      setConversations(remaining);
      setActiveConversationId(null);
      pushToast(isDelete ? 'Group deleted' : 'Left group', 'info');
      onClose();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Action failed', 'danger');
    }
  };

  const members = conversation.members ?? [];

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto tg-scroll rounded-3xl bg-[var(--tg-sidebar)] border border-[var(--tg-border)] shadow-2xl p-5 sm:p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold flex items-center gap-2">
            <Users className="w-4 h-4 text-[var(--tg-accent)]" />
            {isAdmin ? 'Manage Group' : 'Group Info'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-[var(--tg-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSaveInfo} className="space-y-3.5">
          <div className="flex flex-col items-center gap-2">
            <label className={`relative ${isAdmin ? 'cursor-pointer group' : ''}`}>
              <Avatar
                username={username || 'grp'}
                displayName={name || 'Group'}
                avatarUrl={avatarUrl}
                size="xl"
              />
              {isAdmin && (
                <>
                  <span className="absolute bottom-0 right-0 w-7 h-7 rounded-full bg-[var(--tg-accent)] text-white flex items-center justify-center shadow-lg">
                    <Camera className="w-3.5 h-3.5" />
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handleAvatarPick}
                    className="hidden"
                  />
                </>
              )}
            </label>
            {isAdmin && avatarUrl && (
              <button
                type="button"
                onClick={() => setAvatarUrl(null)}
                className="text-[11px] text-rose-400 hover:underline cursor-pointer"
              >
                Remove group photo
              </button>
            )}
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">Group Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!isAdmin}
              maxLength={60}
              required
              className="mt-1 w-full px-3.5 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm disabled:opacity-75 focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">
              Group @username {isAdmin && <span className="text-emerald-500">(editable)</span>}
            </label>
            <div className="relative mt-1">
              <span className="absolute left-3.5 top-2 text-sm text-[var(--tg-muted)]">@</span>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ''))}
                disabled={!isAdmin}
                maxLength={24}
                required
                className="w-full pl-8 pr-3.5 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm disabled:opacity-75 focus:outline-none focus:border-[var(--tg-accent)]"
              />
            </div>
          </div>

          <div>
            <label className="text-xs font-medium text-[var(--tg-muted)]">Bio</label>
            <textarea
              rows={2}
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              disabled={!isAdmin}
              placeholder={isAdmin ? 'Write a group bio...' : 'No bio'}
              maxLength={200}
              className="mt-1 w-full px-3.5 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-sm resize-none disabled:opacity-75 focus:outline-none focus:border-[var(--tg-accent)]"
            />
          </div>

          {isAdmin && (
            <button
              type="submit"
              disabled={saving}
              className="w-full py-2.5 rounded-xl bg-[var(--tg-accent)] hover:bg-[var(--tg-accent-hover)] disabled:opacity-50 text-white text-sm font-semibold cursor-pointer transition"
            >
              {saving ? 'Saving...' : 'Save Group Changes'}
            </button>
          )}
        </form>

        {/* Members List & Add Member */}
        <div className="pt-2 border-t border-[var(--tg-border)] space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--tg-muted)]">
              Members ({members.length})
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-500">
              <Lock className="w-3 h-3" /> E2EE
            </span>
          </div>

          {isAdmin && (
            <div className="relative">
              <UserPlus className="w-3.5 h-3.5 text-[var(--tg-muted)] absolute left-3 top-2.5" />
              <input
                type="text"
                value={addQuery}
                onChange={(e) => setAddQuery(e.target.value)}
                placeholder="Add member by @username..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-[var(--tg-surface)] border border-[var(--tg-border)] text-xs focus:outline-none focus:border-[var(--tg-accent)]"
              />
              {addResults.length > 0 && (
                <div className="mt-1.5 max-h-32 overflow-y-auto tg-scroll rounded-xl border border-[var(--tg-border)] bg-[var(--tg-bg)] divide-y divide-[var(--tg-border)]">
                  {addResults.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      disabled={addingId === u.id}
                      onClick={() => void handleAddMember(u)}
                      className="w-full flex items-center justify-between px-3 py-2 hover:bg-[var(--tg-surface)] text-left cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold truncate">{u.displayName}</div>
                        <div className="text-[11px] text-[var(--tg-accent)]">@{u.username}</div>
                      </div>
                      <span className="text-[11px] font-semibold text-[var(--tg-accent)]">
                        {addingId === u.id ? 'Adding...' : '+ Add'}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="max-h-44 overflow-y-auto tg-scroll space-y-1">
            {members.map((m) => (
              <div
                key={m.id}
                className="flex items-center justify-between gap-2 px-2 py-1.5 rounded-xl bg-[var(--tg-surface)]/55"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Avatar
                    username={m.username}
                    displayName={m.displayName}
                    avatarUrl={m.avatarUrl}
                    size="xs"
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-semibold truncate flex items-center gap-1">
                      <span className="truncate">{m.displayName}</span>
                      <VerifiedBadge user={m} />
                    </div>
                    <div className="text-[11px] text-[var(--tg-muted)] truncate">
                      @{m.username} • {m.groupRole}
                    </div>
                  </div>
                </div>
                {isAdmin && m.groupRole !== 'owner' && m.id !== user.id && (
                  <button
                    type="button"
                    onClick={() => void handleRemoveMember(m.id, m.username)}
                    title={`Remove @${m.username}`}
                    className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/15 cursor-pointer shrink-0"
                  >
                    <UserMinus className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="pt-2 border-t border-[var(--tg-border)] flex gap-2">
          <button
            type="button"
            onClick={() => void handleLeaveOrDelete(false)}
            className="flex-1 py-2 rounded-xl bg-[var(--tg-surface)] hover:bg-[var(--tg-surface-hover)] text-xs font-semibold text-amber-500 flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" /> Leave Group
          </button>
          {isOwner && (
            <button
              type="button"
              onClick={() => void handleLeaveOrDelete(true)}
              className="flex-1 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-xs font-semibold text-rose-500 flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" /> Delete Group
            </button>
          )}
        </div>
      </motion.div>
    </div>
  );
};
