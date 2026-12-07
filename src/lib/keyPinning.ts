import type { PublicUser } from '../types';
import { sha256Hex } from './crypto';

export interface PinnedPeerKeyRecord {
  fingerprint: string;
  identityPublicKey: string;
  signingPublicKey: string;
  firstSeenAt: number;
  verifiedAt: number | null;
}

export type KeyPinCheckResult =
  | { status: 'skipped' }
  | { status: 'pinned'; fingerprint: string; verified: false }
  | { status: 'ok'; fingerprint: string; verified: boolean }
  | { status: 'changed'; previousFingerprint: string; newFingerprint: string };

function storageKey(myUserId: string): string {
  return `outpost_key_pins_v1:${myUserId}`;
}

function readPinStore(myUserId: string): Record<string, PinnedPeerKeyRecord> {
  try {
    const raw = window.localStorage.getItem(storageKey(myUserId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, PinnedPeerKeyRecord>)
      : {};
  } catch {
    return {};
  }
}

function writePinStore(myUserId: string, pins: Record<string, PinnedPeerKeyRecord>): void {
  try {
    window.localStorage.setItem(storageKey(myUserId), JSON.stringify(pins));
  } catch {
    // Ignore localStorage quota/private-mode errors
  }
}

export async function computePeerKeyFingerprint(
  identityPublicKey: string,
  signingPublicKey: string
): Promise<string> {
  const bytes = new TextEncoder().encode(`${identityPublicKey}:${signingPublicKey}`);
  const hex = await sha256Hex(bytes);
  return hex.slice(0, 16).toUpperCase().match(/.{1,4}/g)?.join(' ') ?? hex.slice(0, 16);
}

/**
 * Trust-On-First-Use (TOFU) public key pinning.
 * Detects if a remote server ever substitutes a peer's X25519/Ed25519 public keys.
 */
export async function verifyOrPinPeerKey(
  myUserId: string,
  peer: Pick<PublicUser, 'id' | 'identityPublicKey' | 'signingPublicKey'>
): Promise<KeyPinCheckResult> {
  if (!peer.identityPublicKey || !peer.signingPublicKey || typeof window === 'undefined') {
    return { status: 'skipped' };
  }

  const fingerprint = await computePeerKeyFingerprint(
    peer.identityPublicKey,
    peer.signingPublicKey
  );
  const store = readPinStore(myUserId);
  const existing = store[peer.id];

  if (!existing) {
    store[peer.id] = {
      fingerprint,
      identityPublicKey: peer.identityPublicKey,
      signingPublicKey: peer.signingPublicKey,
      firstSeenAt: Date.now(),
      verifiedAt: null,
    };
    writePinStore(myUserId, store);
    return { status: 'pinned', fingerprint, verified: false };
  }

  if (
    existing.identityPublicKey === peer.identityPublicKey &&
    existing.signingPublicKey === peer.signingPublicKey
  ) {
    return { status: 'ok', fingerprint: existing.fingerprint, verified: Boolean(existing.verifiedAt) };
  }

  return {
    status: 'changed',
    previousFingerprint: existing.fingerprint,
    newFingerprint: fingerprint,
  };
}

export async function trustAndMarkPeerKeyVerified(
  myUserId: string,
  peer: Pick<PublicUser, 'id' | 'identityPublicKey' | 'signingPublicKey'>
): Promise<string> {
  const fingerprint = await computePeerKeyFingerprint(
    peer.identityPublicKey,
    peer.signingPublicKey
  );
  if (typeof window === 'undefined') return fingerprint;

  const store = readPinStore(myUserId);
  const existing = store[peer.id];
  store[peer.id] = {
    fingerprint,
    identityPublicKey: peer.identityPublicKey,
    signingPublicKey: peer.signingPublicKey,
    firstSeenAt: existing?.firstSeenAt ?? Date.now(),
    verifiedAt: Date.now(),
  };
  writePinStore(myUserId, store);
  return fingerprint;
}

export function isPeerKeyVerifiedLocally(
  myUserId: string,
  peer: Pick<PublicUser, 'id' | 'identityPublicKey' | 'signingPublicKey'>
): boolean {
  if (typeof window === 'undefined') return false;
  const store = readPinStore(myUserId);
  const existing = store[peer.id];
  if (!existing || !existing.verifiedAt) return false;
  return (
    existing.identityPublicKey === peer.identityPublicKey &&
    existing.signingPublicKey === peer.signingPublicKey
  );
}
