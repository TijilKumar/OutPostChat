export type UserRole = 'USER' | 'SUPER_ADMIN';

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  bio: string;
  avatarUrl: string | null;
  identityPublicKey: string;
  signingPublicKey: string;
  role?: UserRole;
  isVerified?: boolean;
  isVerifiedBot?: boolean;
  lastSeenAt: string;
  isBanned?: boolean;
  storageBytesUsed?: number;
  createdAt?: string;
}

export interface AuthSessionUser extends PublicUser {
  role: UserRole;
  encryptedPrivateKeys: string;
  keySalt: string;
  hasRecoverySetup?: boolean;
}

export interface DecryptedPrivateKeys {
  identityPrivateKey: string; // Base64 X25519 32-byte private key
  signingPrivateKey: string;  // Base64 Ed25519 32-byte private key
}

export type MessageKind =
  | 'text'
  | 'sticker'
  | 'gif'
  | 'image'
  | 'video'
  | 'voice'
  | 'file'
  | 'poll'
  | 'recovery';

export interface EncryptedMediaMeta {
  storagePath: string;
  fileKeyBase64: string;
  fileIvBase64: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  durationSec?: number;
  width?: number;
  height?: number;
}

export interface EncryptedPollData {
  question: string;
  options: string[];
  anonymous: boolean;
  allowsMultiple: boolean;
}

export interface DecryptedMessagePayload {
  kind: MessageKind;
  text?: string;
  poll?: EncryptedPollData;
  recoveryKit?: {
    phrase: string;
    opkeyContent: string;
    username: string;
    createdAt: string;
  };
  replyToId?: string;
  replyPreview?: {
    senderUsername: string;
    snippet: string;
  };
  forwardedFrom?: string;
  silent?: boolean;
  viewOnce?: boolean;
  stickerPackId?: string;
  stickerId?: string;
  stickerUrl?: string;
  gifId?: string;
  gifTitle?: string;
  gifUrl?: string;
  media?: EncryptedMediaMeta;
  sentAt: number;
}

export type DeliveryStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';

export interface EncryptedMessageRecord {
  id: string;
  conversationId: string;
  senderId: string;
  clientMsgId: string;
  ciphertext: string;
  iv: string;
  aad: string;
  signature: string;
  mediaStoragePath?: string | null;
  mediaSizeBytes?: number;
  isEdited: boolean;
  editedAt?: string | null;
  isSilent?: boolean;
  scheduledFor?: string | null;
  status: DeliveryStatus;
  reactions: Record<string, string>; // userId -> encrypted or plain emoji token
  expiresAt?: string | null;
  createdAt: string;
}

export interface ChatMessage extends EncryptedMessageRecord {
  decrypted?: DecryptedMessagePayload;
  signatureValid?: boolean;
  decryptionError?: string;
}

export interface GroupMemberSummary extends PublicUser {
  groupRole: 'owner' | 'admin' | 'member';
}

export interface ConversationSummary {
  id: string;
  peer: PublicUser;
  isBot?: boolean;
  isGroup?: boolean;
  groupRole?: 'owner' | 'admin' | 'member';
  inviteToken?: string | null;
  encryptedGroupKey?: string;
  keySenderId?: string;
  members?: GroupMemberSummary[];
  memberCount?: number;
  isBlockedByMe?: boolean;
  hasBlockedMe?: boolean;
  disappearingSeconds: number;
  lastMessageAt: string;
  lastMessage?: ChatMessage | null;
  unreadCount: number;
  isPinned?: boolean;
}

export type ThemeMode = 'dark' | 'light';

export type WallpaperStyle =
  | 'outpost-grid'
  | 'telegram-doodles'
  | 'obsidian-clean'
  | 'arctic-slate'
  | 'aurora-borealis'
  | 'sunset-dusk'
  | 'sakura-mist'
  | 'cyber-topo'
  | 'lavender-haze';

export interface PrivacySettings {
  blurOnWindowLeave: boolean;
  blockScreenshots: boolean;
  showWatermark: boolean;
  notificationsEnabled: boolean;
}

export type CallState =
  | 'idle'
  | 'outgoing'
  | 'incoming'
  | 'connecting'
  | 'connected'
  | 'ended';

export interface CallPeerParticipant {
  user: PublicUser;
  conversationId: string;
  status: 'ringing' | 'connecting' | 'connected';
}

export interface ActiveCallInfo {
  callId: string;
  conversationId: string;
  peer: PublicUser;
  peers: CallPeerParticipant[];
  direction: 'outgoing' | 'incoming';
  state: CallState;
  startedAt?: number;
  isMuted: boolean;
  isSpeakerOn: boolean;
  encryptionBadge: 'E2EE + DTLS-SRTP' | 'DTLS-SRTP';
}

export interface SystemBannerState {
  maintenanceMode: boolean;
  registrationOpen: boolean;
  broadcastBanner: string;
}
