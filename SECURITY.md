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
5. **Domain-Separated Auth Proof & Single-Use Login Challenge:**
   - Before sending credentials for signup or login, the browser derives a domain-separated `authProof = PBKDF2-SHA256(password, "outpostchat-auth-v1:" + username, 100000)`. The raw password is never transmitted even in TLS payloads, and the server hashes `authProof` again with **Argon2id** (`m=16384 KiB`, `t=3`, `p=1`) before storage.
   - Login requests fetch a single-use HMAC-signed challenge nonce from `GET /api/auth/challenge` (90s TTL, atomically burned on verification via Upstash Redis or server memory) to prevent captured login payload replay.

### 2.2 Per-Message Ephemeral Key Isolation & TOFU Key Pinning
1. **Per-Message Ephemeral X25519 Key Isolation (`v2` Envelope):**
   - Each message generates a fresh 256-bit random message key (`msgKey`) and a fresh ephemeral **X25519** keypair (`ephPriv` / `ephPub`), combines static + ephemeral ECDH shared secrets via **HKDF-SHA256** (`salt = aad`, `OutPostChat-WrapPeer-v2` / `OutPostChat-WrapSelf-v2`) to wrap `msgKey`, and immediately zeroizes ephemeral and intermediate key buffers (`fill(0)`).
   - Legacy `v1` envelopes using static `X25519(priv_A, pub_B)` + **HKDF-SHA256** (`OutPostChat-Conversation-AES256GCM-v1`) remain supported for backward compatibility.
2. **TOFU Public-Key Pinning & Change Detection:**
   - Clients pin each peer's `identityPublicKey` + `signingPublicKey` SHA-256 fingerprint locally (`outpost_key_pins_v1:<userId>`) on first contact, surface an in-chat warning banner if a peer's public keys ever change, and let users verify & pin the 60-digit Safety Number fingerprint out of band.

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
- **Forward Secrecy Scope:** `v2` envelopes isolate every message under an ephemeral X25519 keypair + random 256-bit message key; however, because browser clients re-derive history on fresh logins from their password-wrapped identity key without device-local ratchet state or rotating offline one-time prekeys (`X3DH`), compromise of a user's long-term identity key + password still affects stored history until the 36-hour purge executes.
- **Auth Proof Model:** Single-use server challenges prevent replay of captured login requests, while a future PAKE migration (e.g., OPAQUE) is required to eliminate sending the deterministic PBKDF2 proof inside the initial TLS login request.

---

## 5. Reporting Vulnerabilities
Please open a private security advisory or contact the maintainer directly. Do not publish unpatched exploits targeting active deployments.
