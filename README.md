<div align="center">
  <img src="./public/logo.png" alt="OutPostChat" width="96" height="96" style="border-radius: 20px;" />
  <h1>OutPostChat</h1>
  <p><strong>Zero-knowledge, end-to-end encrypted anonymous web messenger with 36-hour ephemeral retention.</strong></p>

  <p>
    <a href="#cryptographic-model">Cryptography</a> ·
    <a href="#features">Features</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#local-development">Local Setup</a> ·
    <a href="#deploy-on-vercel">Vercel Deploy</a> ·
    <a href="./SECURITY.md">Security Protocol</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Crypto-X25519%20%2B%20Ed25519%20%2B%20AES--256--GCM-10B981?style=flat-square" alt="Crypto" />
    <img src="https://img.shields.io/badge/Retention-36h%20Auto--Wipe-F59E0B?style=flat-square" alt="36h Auto-Wipe" />
    <img src="https://img.shields.io/badge/Deploy-Vercel%20%2B%20Supabase%20%2B%20Upstash-000000?style=flat-square&logo=vercel" alt="Vercel" />
  </p>
</div>

---

OutPostChat is built around one constraint: **neither the host, database administrator, CDN, nor the platform operator (`blaze`) can read messages, inspect media, or listen to calls.**

Accounts require no email address, phone number, or third-party OAuth. Keys are generated in the browser, private keys are wrapped locally with Argon2id before syncing, and all stored ciphertexts and encrypted media blobs automatically self-destruct within **36 hours**.

---

## Cryptographic Model

| Layer | Primitive / Mechanism | Scope |
|---|---|---|
| **Identity & Key Exchange** | `X25519` (`@noble/curves`) | Generated in browser on signup; public key only on server |
| **Message Authenticity** | `Ed25519` signatures | Every encrypted envelope signed by sender & verified before decryption |
| **Private Key Protection** | `Argon2id` (`16 MiB`) + `AES-256-GCM` | Wraps `{ identityPrivateKey, signingPrivateKey }` client-side |
| **Auth Protocol (PAKE)** | RFC 5054 3072-bit `SRP-6a` + Mandatory Single-Use Challenge | Zero-exposure password verification; no reusable proof on the wire |
| **Forward Secrecy (`v3`)** | `X3DH` Prekeys + **Double Ratchet** (`HKDF` / `HMAC-SHA256`) | Rotating ephemeral X25519 ratchets, atomic one-time prekey burn, TOFU + out-of-band SAS alert |
| **Message Payloads** | `AES-256-GCM` + `AAD` (`convId:senderId:clientMsgId`) | Fresh 96-bit CSPRNG IV per message; prevents ciphertext relocation |
| **Media & Avatars** | Canvas re-encode + per-file `AES-256-GCM` | Strips 100% EXIF/GPS metadata; `.enc` blobs stored with no plaintext filename/MIME |
| **Voice Calls** | `WebRTC` (`DTLS-SRTP`) + optional Insertable Streams | Peer-to-peer audio; SDP offers, answers & ICE candidates encrypted with `AES-256-GCM` |

Full protocol details and threat model: **[SECURITY.md](./SECURITY.md)**.

---

## Features

### Messaging & Media
- **Zero-PII Anonymous Accounts:** Sign up with an immutable lowercase `username` (`^[a-z0-9_]{3,24}$`, locked by PostgreSQL trigger), `displayName`, and `password`.
- **Rich E2EE Payloads:** Text, replies (with tap-to-jump highlight), forwards, inline edits (`edited`), reactions, pinned messages, encrypted voice notes (`1x` / `1.5x` / `2x` playback), videos, EXIF-stripped images, and encrypted documents.
- **GIFs & Stickers (Zero IP Leak):** Server-proxied via `/api/media/tenor` and `/api/media/tenor-asset` with strict hostname allowlisting — supports **KLIPY** (lifetime-free), **GIPHY**, **Tenor**, and works out of the box with zero API keys using Google Noto Animated Emoji WebPs.
- **36-Hour Ephemeral Retention + View-Once:** All database messages, media blobs, and stale chats are automatically purged after **36 hours** (enforced via hourly Vercel Cron `/api/cron/purge`, API sweeps, and PostgreSQL cleanup), with shorter per-chat timers (`30s` – `24h`) and `10s` View-Once burn-on-read messages.
- **Delete for Me / Delete for Everyone:** `Delete for Everyone` wipes the ciphertext row and deletes the encrypted blob from Supabase Storage in real time.

### Encrypted Voice Calling
- **1-on-1 & Group Mesh Voice Chats:** Start calls directly from a chat or search result, and invite additional participants live into the active call (`UserPlus` inside the call screen).
- **Minimizable Floating Call Bar:** Collapse an active call into a top floating pill to keep browsing and messaging while talking.
- **Live Audio Meters & Autoplay Recovery:** Real-time Web Audio level bars for mic & peer streams, plus mobile autoplay recovery.

### Background Notifications & Screen Privacy
- **Service Worker Web Push (`/sw.js`):** Sends privacy-safe push alerts (`"New encrypted message"` / `"Incoming Encrypted Call"`) via VAPID even when the browser tab is closed — zero plaintext ever touches push relays.
- **Screen-Privacy Shield:** Instant viewport blur on `window.blur` / `visibilitychange`, shortcut interception (`PrintScreen`, `Ctrl/Cmd+S`, `Ctrl/Cmd+P`, `Ctrl/Cmd+Shift+S`), disabled media drag/context-menu, and optional `@username` + timestamp chat watermark.

### Official `@outpostchat` Announcement Bot & `blaze` Command Center
- **`@outpostchat` Bot:** Verified official service chat using the OutPostChat logo avatar for platform-wide announcements pushed by `blaze` (read-only for users, 36h retention, triggers Web Push).
- **`blaze`-Exclusive Admin Dashboard:** Protected by PostgreSQL `CHECK (role <> 'SUPER_ADMIN' OR username = 'blaze')` and server middleware that returns **`404 Not Found`** to every other user. Provides metadata-only telemetry (user counts, storage used, server memory, rate-limit metrics), account/IP-hash bans, force-logout, maintenance/registration switches, and an immutable append-only audit log.

---

## Architecture

```text
Browser (React + Vite + Zustand)
  ├── Crypto Engine (Web Crypto + @noble/curves + @noble/hashes)
  ├── WebRTC Audio (DTLS-SRTP + Encrypted SDP/ICE)
  └── Service Worker (/sw.js) for Closed-Tab VAPID Web Push
          │
          ├── HTTPS (HttpOnly SameSite=Strict Cookies + CSRF Header) ──▶ Vercel Serverless (api/)
          │                                                                 ├── Upstash Redis (@upstash/ratelimit)
          │                                                                 ├── Hourly Cron (/api/cron/purge, 36h)
          │                                                                 └── GIF/Sticker Proxy (Zero Client IP Leak)
          │                                                                         │
          └── Supabase Realtime (Broadcast & Presence) ─────────────────────▶ Supabase (PostgreSQL + RLS + Private Storage)
```

---

## Local Development

### 1. Install dependencies
```bash
npm install
```

### 2. Run immediately (Sandbox Mode)
OutPostChat runs out of the box without external credentials in development (using an in-memory sandbox store for fast local testing):

```bash
npm run dev
```

To test across your **laptop and phone on the same Wi-Fi** (with automatic local HTTPS so Web Crypto API and microphone access work on Android/iOS):

```bash
npm run dev:mobile
```
Open `https://<your-local-ip>:5173` on your phone and accept the local dev certificate prompt once.

### 3. Tests & Production Build
```bash
npm test        # Runs crypto + API hardening/IDOR/retention/push suites (Vitest)
npm run build   # TypeScript check + Vite production bundle
```

---

## Production Setup (Supabase + Upstash + Vercel)

### 1. Database & Storage ([supabase/schema.sql](./supabase/schema.sql))
1. Create a project at [Supabase](https://supabase.com/dashboard).
2. Open **SQL Editor**, paste the full contents of [`supabase/schema.sql`](./supabase/schema.sql), and run it.
   - Creates all tables, immutable `username` and `admin_audit_logs` triggers, `SUPER_ADMIN` constraint, strict RLS policies, `purge_expired_ephemeral_data()`, and storage buckets.

### 2. Environment Variables
Copy `.env.example` to `.env.local` (for local full-stack) or add these in **Vercel → Project Settings → Environment Variables**:

| Variable | Required | Where to get it |
|---|---|---|
| `VITE_SUPABASE_URL` | Yes | Supabase → Project Settings → Data API → Project URL |
| `VITE_SUPABASE_ANON_KEY` | Yes | Supabase → Project Settings → API Keys → `anon` key |
| `SUPABASE_URL` | Yes | Same Supabase Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Yes | Supabase → Project Settings → API Keys → `service_role` (server-only) |
| `UPSTASH_REDIS_REST_URL` | Yes | [Upstash Console](https://console.upstash.com) → Database → REST API |
| `UPSTASH_REDIS_REST_TOKEN` | Yes | [Upstash Console](https://console.upstash.com) → Database → REST API |
| `SESSION_HMAC_SECRET` | Yes | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `CSRF_SECRET` | Optional | Separate 64-char hex random secret |
| `ADMIN_USERNAME` | Yes | Keep as `blaze` |
| `ADMIN_BOOTSTRAP_PASSWORD` | Yes | Strong password (10+ chars) used to seed `blaze` on first boot |
| `ADMIN_TOTP_SECRET` | Optional | Base32 secret to require 6-digit 2FA on admin actions |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Optional | `npx web-push generate-vapid-keys` (for closed-tab Web Push) |
| `VAPID_SUBJECT` | Optional | Contact URI, e.g. `mailto:admin@yourdomain.com` |
| `CRON_SECRET` | Recommended | Random secret to protect `/api/cron/purge` |
| `KLIPY_API_KEY` / `GIPHY_API_KEY` | Optional | Free GIF/Sticker search key ([KLIPY](https://partner.klipy.com) or [GIPHY API](https://developers.giphy.com/)) |
| `VITE_TURN_URLS` / `VITE_TURN_USERNAME` / `VITE_TURN_CREDENTIAL` | Optional | TURN relay for WebRTC calls across strict mobile/symmetric NATs |

### 3. Deploy on Vercel
Import the repository at [vercel.com/new](https://vercel.com/new). [`vercel.json`](./vercel.json) automatically configures:
- Vite static build (`dist/`) + Serverless API routes (`api/**`)
- Hourly 36-hour purge cron (`/api/cron/purge`)
- Strict security headers (`CSP`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `COOP`, `CORP`, `HSTS`)

---

## Project Layout

```text
├── api/
│   ├── _lib/             # Argon2id/HMAC/CSRF/blaze guards, Upstash ratelimit, web-push, 36h retention
│   ├── __tests__/        # Security, IDOR, XSS, SSRF, retention, bot, & push tests
│   ├── admin/            # blaze-exclusive telemetry & privileged actions (404 to everyone else)
│   ├── auth/             # Zero-PII signup, constant-time login, logout, session check
│   ├── bot/              # Official @outpostchat announcements feed
│   ├── calls/            # Encrypted WebRTC signaling relay + call push trigger
│   ├── conversations/    # 1-on-1 chat creation & disappearing timer config
│   ├── cron/             # Hourly 36h ephemeral purge endpoint
│   ├── media/            # Signed E2EE media URLs & zero-IP-leak GIF/sticker proxy
│   ├── messages/         # Ciphertext persistence, edit, react, read status, delete for me/everyone
│   ├── profile/          # Display name, bio, EXIF-stripped avatar updates (username immutable)
│   ├── push/             # VAPID public key & subscription management
│   ├── system/           # Public maintenance/registration/banner status
│   └── users/            # Wildcard-safe @username search
├── public/
│   ├── logo.png          # OutPostChat icon & official bot avatar
│   ├── sw.js             # Background Web Push Service Worker
│   └── manifest.webmanifest
├── src/
│   ├── components/       # Telegram-style Sidebar, ChatPane, MessageBubble, VoiceCallModal, AdminDashboard
│   ├── hooks/            # WebRTC mesh calling, Supabase Realtime, screen-privacy shield
│   ├── lib/              # X25519/Ed25519/Argon2id/AES-GCM crypto, push client, stickers, API client
│   └── store/            # Zustand in-memory state (never persists plaintext private keys)
├── supabase/
│   └── schema.sql        # Full PostgreSQL + RLS + triggers + storage bucket setup
├── SECURITY.md           # Cryptographic protocol & threat model
└── vercel.json           # Build, SPA rewrites, hourly cron, & CSP/security headers
```
