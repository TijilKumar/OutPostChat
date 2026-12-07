# OutPostChat Security & Cryptographic Architecture (`SECURITY.md`)

## 1. Zero-Knowledge Threat Model
OutPostChat is designed so that **neither the server operator, database administrator, CDN, Supabase, Upstash, nor the platform owner (`blaze`) can decrypt user messages, voice notes, media attachments, stickers, GIFs, or 1-on-1 voice calls**.

The server acts purely as a zero-knowledge relay and ciphertext store.

---

## 2. Client-Side Cryptographic Protocol

### 2.1 Identity & Signing Key Generation (Signup)
Upon account creation in the browser:
1. **Key Exchange Keypair (X25519):** Generated locally via `@noble/curves/ed25519` (`x25519`).
2. **Signature Keypair (Ed25519):** Generated locally via `@noble/curves/ed25519` (`ed25519`).
3. **Password Key Derivation (KEK):**
   - A 16-byte random `key_salt` is generated via `crypto.getRandomValues`.
   - The client derives a 256-bit Key Encryption Key (KEK) from the user's password and `key_salt` using **Argon2id** (`m=16384 KiB` / 16 MiB, `t=3`, `p=1`).
4. **Private Key Protection:**
   - `{ identityPrivateKey, signingPrivateKey }` is encrypted client-side with **AES-256-GCM** using the Argon2id-derived KEK and a random 12-byte IV.
   - Only `{ identityPublicKey, signingPublicKey, encryptedPrivateKeys, keySalt }` is transmitted to the server. Plaintext private keys **never** leave the browser.
5. **Zero-Exposure SRP-6a PAKE & Mandatory Single-Use Challenge:**
   - Neither raw passwords nor deterministic reusable authentication proofs are transmitted over the wire on signup or login.
   - Signup computes a 3072-bit RFC 5054 (Group 15) **SRP-6a** salt + verifier (`v = g^x mod N`) from `PBKDF2-SHA256(password, "outpostchat-srp-v1:" + username + ":" + srpSalt, 100000)` in the browser.
   - Login enforces a mandatory 3-step challenge-response: `GET /api/auth/challenge?username=...` (single-use HMAC-signed nonce, 90s TTL, atomically burned in `POST /api/auth/login-init`) followed by `POST /api/auth/login` verifying an ephemeral SRP-6a proof `M1` + single-use encrypted `srpSessionToken` and returning `M2` for mutual server authentication.

### 2.2 X3DH + Double Ratchet Forward Secrecy & Key Verification
1. **X3DH One-Time Prekey Handshake & Double Ratchet (`v3` Envelope):**
   - Each authenticated browser device generates an Ed25519-signed **X25519 Signed Prekey** and a batch of **One-Time X25519 Prekeys** stored locally in IndexedDB (`outpostchat_ratchet_v3`), uploading only public keys to `POST /api/keys/prekeys`.
   - `GET /api/keys/prekeys?userId=...` atomically pops and deletes one one-time prekey so it can never be reused.
   - Initiators derive the initial session secret via **X3DH** (`DH1 || DH2 || DH3 || DH4` -> `HKDF-SHA256`, `OutPostChat-X3DH-v3`) after verifying the peer's signed-prekey Ed25519 signature, then advance a **Double Ratchet** (`KDF_RK` / `KDF_CK` with ephemeral X25519 key rotation per reply and `HMAC-SHA256` symmetric chain key rotation per message).
   - Consumed one-time prekey private keys, old root keys, old chain keys, old ephemeral ratchet private keys, and per-message keys are deleted/zeroized immediately so future compromise of long-term identity keys cannot decrypt previously rotated ratchet messages.
2. **TOFU Pinning, First-Contact Unverified Alert & Out-of-Band Verification:**
   - Clients pin each peer's `identityPublicKey` + `signingPublicKey` SHA-256 fingerprint locally (`outpost_key_pins_v1:<userId>`), surface an amber **First-Contact Unverified** notice until out-of-band Safety Number / 16-char SAS verification is completed, and display a red security alert banner if a peer's public keys ever change.

### 2.3 Message & Media Encryption
- **Cipher:** `AES-256-GCM` via native Web Crypto API (`crypto.subtle`).
- **IV:** Fresh 96-bit (12-byte) CSPRNG nonce per message (`crypto.getRandomValues`).
- **Associated Data (AAD):** `conversationId:senderId:clientMsgId` — cryptographically binds every ciphertext to its conversation, sender, and message ID to prevent ciphertext transplantation or replay.
- **Authenticity Signature:** Every `{ ciphertext, iv, aad }` tuple is signed using the sender's **Ed25519** `signingPrivateKey`. Recipients verify the signature against the sender's `signingPublicKey` before rendering.
- **Media Attachments & EXIF Stripping:**
  - Profile avatars and uploaded images are re-encoded on an HTML5 `<canvas>` prior to encryption/upload, stripping all EXIF, GPS, and camera metadata.
  - Chat files (images, videos, voice notes, documents) are encrypted locally with a fresh random 256-bit `fileKey` + 12-byte `fileIv` (`AES-256-GCM`). Only the opaque `.enc` blob is uploaded to Supabase Storage; `{ storagePath, fileKey, fileIv, fileName, mimeType, sizeBytes, sha256 }` travels solely inside the E2EE message payload.

### 2.4 Encrypted 1-on-1 Voice Calls
- **Media Plane:** Peer-to-peer WebRTC enforcing **DTLS-SRTP**.
- **Frame-Level E2EE (Insertable Streams):** Where the browser exposes `RTCRtpScriptTransform` or `createEncodedStreams()`, OutPostChat layers an additional per-call `AES-256-GCM` frame cipher derived from `HKDF(sharedSecret, callId, "OutPostChat-Call-E2EE-v1")`.
- **Signaling Plane:** SDP offers/answers and ICE candidates are encrypted with the `conversationKey` (`AES-256-GCM`) before broadcast over Supabase Realtime.

---

## 3. Server & Application Hardening
- **No IDOR:** Every API endpoint derives `userId` strictly from the verified `HttpOnly` session cookie and validates conversation participation server-side.
- **XSS & Session Theft Defense:** Auth sessions live exclusively in `HttpOnly`, `Secure`, `SameSite=Strict` cookies (never `localStorage`). Strict CSP in `vercel.json` disables `unsafe-eval` and inline scripts. Zero `dangerouslySetInnerHTML`.
- **CSRF & Origin Defense:** Mutating endpoints enforce `Origin` validation + double-submit `X-OutPost-CSRF` header check.
- **Rate Limiting:** Upstash Redis sliding-window rate limits on signup, login, profile updates, message sends, and media upload URL minting.
- **Immutable Username:** Enforced by PostgreSQL `CHECK` regex, `UNIQUE` index, and `BEFORE UPDATE` trigger.
- **Exclusive `blaze` Admin Guard:**
  - PostgreSQL constraint `CHECK (role <> 'SUPER_ADMIN' OR username = 'blaze')`.
  - Server-side `requireBlazeAdmin` verifies active session, `username === 'blaze'`, and `role === 'SUPER_ADMIN'`.
  - All non-`blaze` requests to `/api/admin/*` receive `404 Not Found` (preventing endpoint enumeration).
  - Sensitive admin mutations require password re-authentication (and optional TOTP verification) and write to an append-only `admin_audit_logs` table protected by a `BEFORE UPDATE OR DELETE` trigger.

---

## 4. Known Boundaries & Web E2EE Limitations
- **Browser JS Delivery Trust:** Like all web-based E2EE apps, client JavaScript is served by the hosting provider/CDN. OutPostChat prevents database, storage, and passive relay access to plaintext, but cannot cryptographically defend against a maliciously modified frontend bundle served by the origin operator.
- **Metadata Visibility:** The server requires operational metadata to route and rate-limit traffic: participant UUIDs, message timestamps, ciphertext byte sizes, read/delivery states, reactions, and HMAC-hashed client IPs (for abuse bans).
- **Forward Secrecy Scope:** `v3` Double Ratchet sessions (`X3DH` + rotating DH/chain ratchets) provide forward secrecy and post-compromise recovery for active browser sessions once prekeys are exchanged; if a peer has not yet published prekeys, messages fall back to `v2` per-message ephemeral key isolation. Because forward-secret `v3` ratchet keys are deleted after decryption, already-decrypted `v3` messages are cached locally on the decrypting browser (`IndexedDB`) and cannot be re-decrypted from server ciphertext on an untrusted new device.
- **Unverified First-Contact Keys:** Without out-of-band Safety Number / SAS verification, first-contact public keys fetched from the directory remain vulnerable to an active first-contact server MITM; the UI explicitly labels unverified first contacts until confirmed out-of-band.

---

## 5. Reporting Vulnerabilities
Please open a private security advisory or contact the maintainer directly. Do not publish unpatched exploits targeting active deployments.
