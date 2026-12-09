import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedAdminClient: SupabaseClient | null = null;

export function isSupabaseConfigured(): boolean {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return Boolean(
    url &&
      key &&
      !url.includes('your-project-ref') &&
      !key.includes('your-supabase-service-role-key')
  );
}

export function getSupabaseAdmin(): SupabaseClient {
  if (!isSupabaseConfigured()) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured');
  }
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );
  }
  return cachedAdminClient;
}

// ============================================================================
// Local Development Sandbox Store (ONLY active when Supabase env is unset
// and NODE_ENV !== 'production' so `npm run dev` works out-of-the-box)
// ============================================================================
export interface SandboxDb {
  users: Array<{
    id: string;
    username: string;
    display_name: string;
    bio: string;
    avatar_url: string | null;
    role: 'USER' | 'SUPER_ADMIN';
    password_hash: string;
    srp_salt: string | null;
    srp_verifier: string | null;
    signed_prekey_id: number | null;
    signed_prekey_public: string | null;
    signed_prekey_signature: string | null;
    identity_public_key: string;
    signing_public_key: string;
    encrypted_private_keys: string;
    key_salt: string;
    is_banned: boolean;
    ban_reason: string | null;
    is_verified?: boolean;
    recovery_srp_salt?: string | null;
    recovery_srp_verifier?: string | null;
    recovery_encrypted_keys?: string | null;
    recovery_key_salt?: string | null;
    storage_bytes_used: number;
    last_seen_at: string;
    created_at: string;
    updated_at: string;
  }>;
  sessions: Array<{
    id: string;
    user_id: string;
    token_hash: string;
    ip_hash: string | null;
    device_id_hash: string | null;
    device_fp_hash: string | null;
    user_agent_summary: string | null;
    expires_at: string;
    revoked_at: string | null;
    created_at: string;
  }>;
  user_devices: Array<{
    id: string;
    user_id: string;
    ip_hash: string;
    device_id_hash: string | null;
    device_fp_hash: string | null;
    last_seen_at: string;
    created_at: string;
  }>;
  signup_cooldowns: Array<{
    id: string;
    identifier_kind: 'device_id' | 'device_fp' | 'ip_device';
    identifier_hash: string;
    expires_at: string;
    created_at: string;
  }>;
  conversations: Array<{
    id: string;
    participant_a: string;
    participant_b: string;
    disappearing_seconds: number;
    last_message_at: string;
    created_at: string;
  }>;
  messages: Array<{
    id: string;
    conversation_id: string;
    sender_id: string;
    client_msg_id: string;
    ciphertext: string;
    iv: string;
    aad: string;
    signature: string;
    media_storage_path: string | null;
    media_size_bytes: number;
    is_edited: boolean;
    edited_at: string | null;
    status: 'sent' | 'delivered' | 'read';
    is_silent?: boolean;
    scheduled_for?: string | null;
    reactions: Record<string, string>;
    deleted_for_users: string[];
    expires_at: string | null;
    created_at: string;
  }>;
  system_settings: {
    id: 1;
    maintenance_mode: boolean;
    registration_open: boolean;
    broadcast_banner: string;
    updated_by: string | null;
    updated_at: string;
  };
  banned_identifiers: Array<{
    id: string;
    kind: 'ip_hash' | 'device_id' | 'device_fp' | 'username';
    value: string;
    reason: string;
    created_by: string;
    created_at: string;
  }>;
  admin_audit_logs: Array<{
    id: string;
    admin_id: string;
    action: string;
    target_username: string | null;
    metadata: Record<string, unknown>;
    created_at: string;
  }>;
  push_subscriptions: Array<{
    id: string;
    user_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    created_at: string;
  }>;
  bot_announcements: Array<{
    id: string;
    text: string;
    created_by: string | null;
    expires_at: string;
    created_at: string;
  }>;
  user_prekeys: Array<{
    id: string;
    user_id: string;
    key_id: string;
    public_key: string;
    created_at: string;
  }>;
  groups: Array<{
    id: string;
    username: string;
    name: string;
    bio: string;
    avatar_url: string | null;
    owner_id: string;
    invite_token?: string | null;
    is_verified?: boolean;
    disappearing_seconds: number;
    last_message_at: string;
    created_at: string;
  }>;
  blocked_users: Array<{
    id: string;
    blocker_id: string;
    blocked_id: string;
    created_at: string;
  }>;
  group_members: Array<{
    id: string;
    group_id: string;
    user_id: string;
    role: 'owner' | 'admin' | 'member';
    encrypted_group_key: string;
    key_sender_id: string;
    joined_at: string;
  }>;
  group_messages: Array<{
    id: string;
    group_id: string;
    sender_id: string;
    client_msg_id: string;
    ciphertext: string;
    iv: string;
    aad: string;
    signature: string;
    media_storage_path: string | null;
    media_size_bytes: number;
    is_edited: boolean;
    edited_at: string | null;
    is_silent?: boolean;
    scheduled_for?: string | null;
    reactions: Record<string, string>;
    deleted_for_users: string[];
    expires_at: string | null;
    created_at: string;
  }>;
  blobs: Map<string, Uint8Array>;
  reserved_uploads: Map<string, { user_id: string; size_bytes: number; expires_at: number }>;
}

const globalForSandbox = globalThis as unknown as { __outpostSandboxDb?: SandboxDb };

export function getSandboxDb(): SandboxDb {
  if (process.env.NODE_ENV === 'production' && !isSupabaseConfigured()) {
    throw new Error('Production deployment requires Supabase configuration');
  }
  if (!globalForSandbox.__outpostSandboxDb) {
    globalForSandbox.__outpostSandboxDb = {
      users: [],
      sessions: [],
      user_devices: [],
      signup_cooldowns: [],
      conversations: [],
      messages: [],
      system_settings: {
        id: 1,
        maintenance_mode: false,
        registration_open: true,
        broadcast_banner: '',
        updated_by: null,
        updated_at: new Date().toISOString(),
      },
      banned_identifiers: [],
      admin_audit_logs: [],
      push_subscriptions: [],
      bot_announcements: [],
      user_prekeys: [],
      groups: [],
      group_members: [],
      group_messages: [],
      blocked_users: [],
      blobs: new Map(),
      reserved_uploads: new Map(),
    };
  }
  return globalForSandbox.__outpostSandboxDb;
}
