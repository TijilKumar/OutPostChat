-- ==============================================================================
-- OutPostChat — Zero-Knowledge E2EE Supabase PostgreSQL Schema
-- ==============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------------------------------------
-- 1. Users (Zero-PII: no email, no phone, immutable lowercase username)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT UNIQUE NOT NULL CHECK (username ~ '^[a-z0-9_]{3,24}$'),
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40),
  bio TEXT NOT NULL DEFAULT '' CHECK (char_length(bio) <= 160),
  avatar_url TEXT,
  role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER', 'SUPER_ADMIN')),
  password_hash TEXT NOT NULL,
  srp_salt TEXT,
  srp_verifier TEXT,
  signed_prekey_id INTEGER,
  signed_prekey_public TEXT,
  signed_prekey_signature TEXT,
  identity_public_key TEXT NOT NULL,
  signing_public_key TEXT NOT NULL,
  encrypted_private_keys TEXT NOT NULL,
  key_salt TEXT NOT NULL,
  is_banned BOOLEAN NOT NULL DEFAULT FALSE,
  ban_reason TEXT,
  storage_bytes_used BIGINT NOT NULL DEFAULT 0 CHECK (storage_bytes_used >= 0),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT super_admin_only_blaze CHECK (role <> 'SUPER_ADMIN' OR username = 'blaze')
);

CREATE INDEX IF NOT EXISTS idx_users_username ON public.users (username);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON public.users (created_at DESC);

-- Enforce immutable username & prevent unauthorized role escalation at DB level
CREATE OR REPLACE FUNCTION public.enforce_user_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.username IS DISTINCT FROM OLD.username THEN
    RAISE EXCEPTION 'Username is permanently locked and cannot be changed';
  END IF;
  IF NEW.role IS DISTINCT FROM OLD.role AND NEW.username <> 'blaze' THEN
    RAISE EXCEPTION 'SUPER_ADMIN role is restricted exclusively to blaze';
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_immutability ON public.users;
CREATE TRIGGER trg_users_immutability
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_user_immutability();

-- ------------------------------------------------------------------------------
-- 2. Authenticated Sessions (HttpOnly Cookie Backing Store)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  ip_hash TEXT,
  device_id_hash TEXT,
  device_fp_hash TEXT,
  user_agent_summary TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON public.sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON public.sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON public.sessions (expires_at);

-- ------------------------------------------------------------------------------
-- 3. 1-on-1 Encrypted Conversations
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  participant_a UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  participant_b UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  disappearing_seconds INTEGER NOT NULL DEFAULT 0 CHECK (disappearing_seconds >= 0 AND disappearing_seconds <= 2592000),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT distinct_ordered_participants CHECK (participant_a < participant_b),
  CONSTRAINT unique_participant_pair UNIQUE (participant_a, participant_b)
);

CREATE INDEX IF NOT EXISTS idx_conversations_a ON public.conversations (participant_a, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_b ON public.conversations (participant_b, last_message_at DESC);

-- ------------------------------------------------------------------------------
-- 4. Zero-Knowledge Encrypted Messages (Server stores opaque ciphertext only)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  aad TEXT NOT NULL,
  signature TEXT NOT NULL,
  media_storage_path TEXT UNIQUE,
  media_size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (media_size_bytes >= 0),
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'delivered', 'read')),
  reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_for_users UUID[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '36 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_client_msg UNIQUE (conversation_id, sender_id, client_msg_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON public.messages (conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_expires_at ON public.messages (expires_at) WHERE expires_at IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 5. System Settings & Controls (Managed exclusively by `blaze`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.system_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  maintenance_mode BOOLEAN NOT NULL DEFAULT FALSE,
  registration_open BOOLEAN NOT NULL DEFAULT TRUE,
  broadcast_banner TEXT NOT NULL DEFAULT '',
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.system_settings (id, maintenance_mode, registration_open, broadcast_banner)
VALUES (1, FALSE, TRUE, '')
ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 6. IP Hash, Device & Account Ban List
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.banned_identifiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('ip_hash', 'device_id', 'device_fp', 'username')),
  value TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_ban_entry UNIQUE (kind, value)
);

CREATE INDEX IF NOT EXISTS idx_banned_kind_val ON public.banned_identifiers (kind, value);

-- ------------------------------------------------------------------------------
-- 7. Immutable Admin Audit Log
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  target_username TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_created_at ON public.admin_audit_logs (created_at DESC);

-- ------------------------------------------------------------------------------
-- 8. Ephemeral One-Time X25519 Prekeys (X3DH + Double Ratchet Forward Secrecy)
-- ------------------------------------------------------------------------------
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS srp_salt TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS srp_verifier TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS signed_prekey_id INTEGER;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS signed_prekey_public TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS signed_prekey_signature TEXT;

CREATE TABLE IF NOT EXISTS public.user_prekeys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_user_prekey UNIQUE (user_id, key_id)
);

CREATE INDEX IF NOT EXISTS idx_user_prekeys_uid ON public.user_prekeys (user_id, created_at ASC);

CREATE OR REPLACE FUNCTION public.prevent_audit_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable and cannot be modified or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_immutable_update ON public.admin_audit_logs;
CREATE TRIGGER trg_audit_immutable_update
  BEFORE UPDATE OR DELETE ON public.admin_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_mutation();

-- ------------------------------------------------------------------------------
-- 8. Strict Row Level Security (Deny all direct anon/public access)
--    All DB queries execute through hardened Vercel Serverless API routes
--    after session, CSRF, rate-limit, and ownership validation.
-- ------------------------------------------------------------------------------
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.banned_identifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 9. Private Encrypted Media Storage Bucket (Supabase Storage)
-- ------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('encrypted-media', 'encrypted-media', FALSE, 26214400)
ON CONFLICT (id) DO NOTHING;

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('avatars', 'avatars', TRUE, 2097152)
ON CONFLICT (id) DO NOTHING;

-- ------------------------------------------------------------------------------
-- 10. Automatic 36-Hour Ephemeral Database Purge Function
--     Removes messages/chats older than 36h and expired sessions.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.purge_expired_ephemeral_data()
RETURNS void AS $$
BEGIN
  DELETE FROM public.messages
  WHERE expires_at <= NOW()
     OR created_at <= NOW() - INTERVAL '36 hours';

  DELETE FROM public.conversations
  WHERE last_message_at <= NOW() - INTERVAL '36 hours';

  DELETE FROM public.sessions
  WHERE expires_at <= NOW();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ------------------------------------------------------------------------------
-- 11. Web Push Subscriptions (Privacy-safe background alerts for closed tabs)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_push_user_id ON public.push_subscriptions (user_id);
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 12. Official OutPostChat Bot Announcements (36h auto-expiring)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bot_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1000),
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '36 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_announcements_created ON public.bot_announcements (created_at ASC);
ALTER TABLE public.bot_announcements ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 13. Device Tracking & 4-Hour Signup Cooldowns (Anti-Abuse + IP/Device Bans)
-- ------------------------------------------------------------------------------
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS device_id_hash TEXT;
ALTER TABLE public.sessions ADD COLUMN IF NOT EXISTS device_fp_hash TEXT;

ALTER TABLE public.banned_identifiers DROP CONSTRAINT IF EXISTS banned_identifiers_kind_check;
ALTER TABLE public.banned_identifiers
  ADD CONSTRAINT banned_identifiers_kind_check
  CHECK (kind IN ('ip_hash', 'device_id', 'device_fp', 'username'));

CREATE TABLE IF NOT EXISTS public.user_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  ip_hash TEXT NOT NULL,
  device_id_hash TEXT,
  device_fp_hash TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_devices_uid ON public.user_devices (user_id);
CREATE INDEX IF NOT EXISTS idx_user_devices_ip ON public.user_devices (ip_hash);
CREATE INDEX IF NOT EXISTS idx_user_devices_did ON public.user_devices (device_id_hash);
CREATE INDEX IF NOT EXISTS idx_user_devices_dfp ON public.user_devices (device_fp_hash);
ALTER TABLE public.user_devices ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.signup_cooldowns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  identifier_kind TEXT NOT NULL CHECK (identifier_kind IN ('device_id', 'device_fp', 'ip_device')),
  identifier_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_signup_cooldown UNIQUE (identifier_kind, identifier_hash)
);

CREATE INDEX IF NOT EXISTS idx_signup_cooldowns_exp ON public.signup_cooldowns (expires_at);
ALTER TABLE public.signup_cooldowns ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 14. End-to-End Encrypted Group Chats (Mutable Group Username, Name, PFP & Bio)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT UNIQUE NOT NULL CHECK (username ~ '^[a-z0-9_]{3,24}$'),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  bio TEXT NOT NULL DEFAULT '' CHECK (char_length(bio) <= 200),
  avatar_url TEXT,
  owner_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  disappearing_seconds INTEGER NOT NULL DEFAULT 0 CHECK (disappearing_seconds >= 0 AND disappearing_seconds <= 2592000),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_groups_username ON public.groups (username);
CREATE INDEX IF NOT EXISTS idx_groups_last_msg ON public.groups (last_message_at DESC);
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.group_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  encrypted_group_key TEXT NOT NULL,
  key_sender_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_group_member UNIQUE (group_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_group_members_uid ON public.group_members (user_id);
CREATE INDEX IF NOT EXISTS idx_group_members_gid ON public.group_members (group_id);
ALTER TABLE public.group_members ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.group_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  aad TEXT NOT NULL,
  signature TEXT NOT NULL,
  media_storage_path TEXT UNIQUE,
  media_size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (media_size_bytes >= 0),
  is_edited BOOLEAN NOT NULL DEFAULT FALSE,
  edited_at TIMESTAMPTZ,
  reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_for_users UUID[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '36 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_group_client_msg UNIQUE (group_id, sender_id, client_msg_id)
);

CREATE INDEX IF NOT EXISTS idx_group_messages_created ON public.group_messages (group_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_group_messages_expires ON public.group_messages (expires_at) WHERE expires_at IS NOT NULL;
ALTER TABLE public.group_messages ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 15. Revocable Group Invite Links
-- ------------------------------------------------------------------------------
ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS invite_token TEXT UNIQUE;
CREATE INDEX IF NOT EXISTS idx_groups_invite_token ON public.groups (invite_token) WHERE invite_token IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 16. Blocked Users (DM & Call Enforcement)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.blocked_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blocker_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  blocked_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT unique_block_pair UNIQUE (blocker_id, blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_blocked_users_blocker ON public.blocked_users (blocker_id);
CREATE INDEX IF NOT EXISTS idx_blocked_users_blocked ON public.blocked_users (blocked_id);
ALTER TABLE public.blocked_users ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 17. Admin-Granted Blue Tick Verification (Users + Groups)
-- ------------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.groups
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- ------------------------------------------------------------------------------
-- 18. Zero-Knowledge Account Recovery (12-Word Recovery Phrase / .opkey Vault)
-- ------------------------------------------------------------------------------
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS recovery_srp_salt TEXT,
  ADD COLUMN IF NOT EXISTS recovery_srp_verifier TEXT,
  ADD COLUMN IF NOT EXISTS recovery_encrypted_keys TEXT,
  ADD COLUMN IF NOT EXISTS recovery_key_salt TEXT;

-- ------------------------------------------------------------------------------
-- 19. Silent & Scheduled Messages
-- ------------------------------------------------------------------------------
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS is_silent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

ALTER TABLE public.group_messages
  ADD COLUMN IF NOT EXISTS is_silent BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_messages_scheduled ON public.messages (scheduled_for) WHERE scheduled_for IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_group_messages_scheduled ON public.group_messages (scheduled_for) WHERE scheduled_for IS NOT NULL;
