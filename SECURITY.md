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
   - The client derives a 256-bit Key Encryption Key (KEK) from the user's password and `key_salt` using **Argon2id** (`m=32768 KiB`, `t=3`, `p=1`).
4. **Private Key Protection:**
   - `{ identityPrivateKey, signingPrivateKey }` is encrypted client-side with **AES-256-GCM** using the Argon2id-derived KEK and a random 12-byte IV.
   - Only `{ identityPublicKey, signingPublicKey, encryptedPrivateKeys, keySalt }` is transmitted to the server. Plaintext private keys **never** leave the browser.
5. **Zero-Knowledge Auth Proof:**
   - Before sending credentials for signup or login, the browser derives a domain-separated `authProof = SHA-256("outpostchat-auth-v1:" + username + ":" + password)` (or PBKDF2 domain-separated proof). The raw password is never transmitted even in TLS payloads, and the server hashes `authProof` again with **Argon2id** before storage.

### 2.2 Conversation Session Key Derivation
For any 1-on-1 conversation between Alice (`id_A`) and Bob (`id_B`):
1. Compute `sharedSecret = X25519(priv_A, pub_B)`.
2. Order participant UUIDs lexicographically: `sortedSalt = UTF8(min(id_A, id_B) + ":" + max(id_A, id_B))`.
3. Derive a 256-bit `conversationKey` using **HKDF-SHA256** (`info = "OutPostChat-Conversation-AES256GCM-v1"`, `salt = sortedSalt`).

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

## 4. Reporting Vulnerabilities
Please open a private security advisory or contact the maintainer directly. Do not publish unpatched exploits targeting active deployments.
