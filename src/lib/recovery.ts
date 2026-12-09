import type { DecryptedPrivateKeys } from '../types';
import {
  randomBytes,
  unlockPrivateKeys,
  wrapPrivateKeysWithPassword,
} from './crypto';
import { createSrpEnrollment } from './srp';

// 256 unambiguous lowercase English words (8 bits per word -> 12 CSPRNG words = 96-bit + Argon2id hardened)
const RECOVERY_WORDS = [
  'able','acid','acre','aged','ally','also','amber','anchor','angel','ankle','apex','arch',
  'area','army','arrow','atlas','atom','audio','aura','auto','avid','axis','badge','baker',
  'bamboo','bank','barn','base','basin','beam','bean','bear','beat','bell','belt','bench',
  'berry','bike','bird','bite','blade','blank','blaze','blend','blink','block','bloom','blown',
  'blue','blunt','board','boat','bold','bolt','bond','bone','book','boost','boot','border',
  'born','boss','both','bowl','boxer','brain','brake','branch','brand','brass','brave','bread',
  'break','brick','brief','bright','brisk','broad','brook','brown','brush','build','bulb','bulk',
  'bullet','bunch','burst','buyer','cabin','cable','cache','cage','calm','camel','camp','canal',
  'candy','canon','cape','card','cargo','carp','carry','cart','case','cash','cast','castle',
  'catch','cause','cave','cedar','cell','chain','chair','chalk','champ','chant','chaos','charm',
  'chart','chase','cheap','check','cheek','cheer','chess','chest','chief','child','chill','chime',
  'chip','choir','chord','chunk','cider','cigar','civic','civil','claim','clamp','clan','clap',
  'clash','class','clay','clean','clear','clerk','click','cliff','climb','cling','clip','cloak',
  'clock','clone','close','cloth','cloud','clown','club','clue','coach','coast','cobra','code',
  'coil','coin','cold','color','comet','comic','coral','core','cork','corn','cost','couch',
  'cough','could','count','court','cover','craft','crane','crash','crate','crawl','crazy','cream',
  'creek','creep','crest','crew','crisp','cross','crowd','crown','crude','cruel','crush','crust',
  'cube','curve','cycle','daily','dairy','daisy','dance','dark','dart','dash','data','dawn',
  'deal','dean','dear','debit','decay','deck','decor','decoy','deed','deep','deer','delay',
  'delta','demo','dense','depot','depth','desk','dial','diary','dice','digit','dime','dine',
  'dingo','disco','dish','disk','ditch','diver','dock','dodge','donor','door','dose','doubt',
  'dough','dove','down','draft','drain','drama','drank','draw','dream','dress','dried','drift',
  'drill','drink','drive','drop','drum','dual','duck','duel','duke','dune','dusk','dust',
] as const;

export interface OpkeyBackupFile {
  v: 1;
  format: 'outpostchat-opkey-v1';
  username: string;
  createdAt: string;
  recoveryPhrase: string;
}

export function normalizeRecoveryPhrase(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function generateRecoveryPhrase(): string {
  const bytes = randomBytes(12);
  const words: string[] = [];
  for (let i = 0; i < 12; i++) {
    words.push(RECOVERY_WORDS[bytes[i] % RECOVERY_WORDS.length]);
  }
  return words.join(' ');
}

export function deriveRecoveryKdfSecret(phrase: string): string {
  return `outpost-recovery-v1:${normalizeRecoveryPhrase(phrase)}`;
}

export function buildOpkeyBackupContent(username: string, recoveryPhrase: string): {
  createdAt: string;
  opkeyContent: string;
} {
  const createdAt = new Date().toISOString();
  const payload: OpkeyBackupFile = {
    v: 1,
    format: 'outpostchat-opkey-v1',
    username: username.trim().toLowerCase(),
    createdAt,
    recoveryPhrase: normalizeRecoveryPhrase(recoveryPhrase),
  };
  return {
    createdAt,
    opkeyContent: JSON.stringify(payload, null, 2),
  };
}

export function parseOpkeyBackupContent(raw: string): OpkeyBackupFile {
  const parsed = JSON.parse(raw) as Partial<OpkeyBackupFile>;
  if (
    parsed.v !== 1 ||
    parsed.format !== 'outpostchat-opkey-v1' ||
    typeof parsed.recoveryPhrase !== 'string' ||
    typeof parsed.username !== 'string'
  ) {
    throw new Error('Invalid .opkey backup file format');
  }
  const normalized = normalizeRecoveryPhrase(parsed.recoveryPhrase);
  if (normalized.split(' ').length !== 12) {
    throw new Error('Corrupted recovery phrase inside .opkey file');
  }
  return {
    v: 1,
    format: 'outpostchat-opkey-v1',
    username: parsed.username.trim().toLowerCase(),
    createdAt: parsed.createdAt || new Date().toISOString(),
    recoveryPhrase: normalized,
  };
}

export function downloadOpkeyFile(username: string, opkeyContent: string): void {
  const cleanUser = username.trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || 'user';
  const blob = new Blob([opkeyContent], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `OutPostChat-${cleanUser}-recovery.opkey`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export async function createRecoveryMaterial(
  username: string,
  privateKeys: DecryptedPrivateKeys,
  existingPhrase?: string
): Promise<{
  phrase: string;
  opkeyContent: string;
  createdAt: string;
  recoverySrpSalt: string;
  recoverySrpVerifier: string;
  recoveryEncryptedKeys: string;
  recoveryKeySalt: string;
}> {
  const phrase = existingPhrase
    ? normalizeRecoveryPhrase(existingPhrase)
    : generateRecoveryPhrase();
  const recoverySecret = deriveRecoveryKdfSecret(phrase);
  const [wrapped, srp] = await Promise.all([
    wrapPrivateKeysWithPassword(privateKeys, recoverySecret),
    createSrpEnrollment(username.trim().toLowerCase(), recoverySecret),
  ]);
  const { createdAt, opkeyContent } = buildOpkeyBackupContent(username, phrase);
  return {
    phrase,
    opkeyContent,
    createdAt,
    recoverySrpSalt: srp.srpSalt,
    recoverySrpVerifier: srp.srpVerifier,
    recoveryEncryptedKeys: wrapped.encryptedPrivateKeys,
    recoveryKeySalt: wrapped.keySalt,
  };
}

export async function unlockPrivateKeysWithRecoveryPhrase(
  phrase: string,
  recoveryKeySalt: string,
  recoveryEncryptedKeys: string
): Promise<DecryptedPrivateKeys> {
  return unlockPrivateKeys(
    deriveRecoveryKdfSecret(phrase),
    recoveryKeySalt,
    recoveryEncryptedKeys
  );
}
