# LoopCall protocol v0.2 (LiveKit SFU)

Normative contract for backend/frontend workers. **Stage-1 spike PASSED**
(2026-12-11: livekit-server 1.14.0 `--dev`, token grants correct, two
fake-media Chromium clients saw each other's audio+video, mute reflected
remotely, data chat round-trip <300 ms, join→first-frame Alice 991 ms /
Bob 381 ms — spike evidence in `docs/ARCHITECTURE.md`). Mesh v0.1 was the
fallback and is now superseded; see `docs/RESEARCH.md` for the comparison.

Media/presence/chat transport is LiveKit. Our Node server's only jobs are:
static hosting, room-id minting, optional room PIN, join rate-limiting, and
issuing LiveKit access tokens. The SFU terminates DTLS-SRTP per hop — the
self-hosted server can access media in memory; never claim otherwise.
Optional E2EE is post-MVP.

## Transport & URLs

- App server (`server.js`): `PORT` env (default 3000; on this dev box use
  `PORT=3001` — 3000 is occupied by an unrelated app), host `0.0.0.0`.
- LiveKit server: separate process, `LIVEKIT_URL` env (default
  `ws://localhost:7880` for local dev). Dev mode:
  `livekit-server --dev` (placeholder key `devkey`/`secret` ONLY for loopback;
  override via `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` env before any exposure).
- HTTP: `GET /` landing (create room / join with code), `GET /r/:roomId`
  serves the same client app (SPA fallback), static files from `public/`.
- Room ids: **server-minted, crypto-random, 12 chars `[a-z0-9]`** (~62 bits).
  Client-chosen/vanity ids are rejected (the token endpoint only accepts a
  `roomId` that matches `^[a-z0-9]{12}$` and was server-minted in this
  process's lifetime — see PIN registry below). Max **8 total participants**
  per room (enforced at token issuance via participant count, see below).

## Token endpoint

`POST /token` (JSON). The endpoint is the auth gate: it must be
rate-limited like credential issuance (see Validation).

Create (landing "Create room" — server mints the id):

```json
{ "name": "Alice", "pin": "optional-4-8-digit" }
→ 200 { "roomId": "abc123xy9k2m", "url": "ws://localhost:7880",
        "token": "<jwt>", "identity": "Alice-a1b2" }
```

Join by link/code (`/r/:roomId` lobby "Join"):

```json
{ "roomId": "abc123xy9k2m", "name": "Bob", "pin": "optional-if-room-has-one" }
→ 200 { "roomId": "abc123xy9k2m", "url": "...", "token": "<jwt>", "identity": "Bob-c3d4" }
→ 403 { "error": "room not found or PIN wrong" }   // generic, see Validation
→ 429 { "error": "too many attempts, try again later" }
```

- Token grants: `{ roomJoin: true, room: roomId, canPublish: true,
  canSubscribe: true, canPublishData: true, canUpdateOwnMetadata: true }`,
  TTL 2 h. `identity` = sanitizedName + `-` + 4 random hex chars (unique per
  issuance; display name goes in the token `name` claim). Never log tokens.
- PIN registry (in-memory): on create with `pin`, store a salted hash
  (crypto.scrypt, random salt; never plaintext) keyed by roomId with an
  expiry (≤ token TTL window; document the exact value in code). On join to a
  PIN room, the supplied `pin` must hash-match; constant-time compare.
  Rooms without a minted id in this process's registry → generic 403
  (do not distinguish unknown room vs wrong PIN vs malformed id).
- Peer cap: before minting for a join, if the room already has ≥8
  participants (LiveKit `RoomServiceClient.listParticipants`), refuse with
  the same generic 403 shape (message may say room full only if it does not
  leak PIN existence — when in doubt use the generic message).

## In-room data messages (LiveKit `publishData`, topic `loopcall`, reliable)

Chat/reactions/hand ride data packets (≤15 KiB). Sender identity is the
token-authenticated participant — never trust a client-supplied sender field.
Packets are **not buffered/replayed**: no chat history in v1; a disconnected
client misses messages (documented limitation, not a bug).

```json
{ "kind": "chat", "text": "hello" }            // ≤500 chars after validation
{ "kind": "reaction", "emoji": "👍" }          // ≤8 codepoints, server/UI sanity
{ "kind": "hand", "raised": true }
```

Receivers render with `textContent` only. Hand state may alternatively use
participant attributes (`setAttributes({ hand: "true" })`); pick ONE
mechanism in the frontend PR and state it in the PR description.

## Client media rules

- `getUserMedia`/`getDisplayMedia` only after the explicit Join click
  (secure context: HTTPS or localhost; feature-detect `navigator.mediaDevices`
  and show plain-English guidance otherwise).
- Constraints: `echoCancellation/noiseSuppression/autoGainControl: true`;
  degrade to audio-only if camera fails; distinct lobby copy for
  `NotAllowedError` / `NotFoundError` / `NotReadableError`.
- Screen share is a separate LiveKit track (`setScreenShareEnabled`), with
  `track.contentHint` (`detail`/`motion`); show a persistent "You're sharing"
  pill; handle track `ended` (browser-chrome stop) by unpublishing.
- Stats: poll `track.getRTCStatsReport()` (livekit-client 2.x API — not
  `getStats()`); surface bitrate/RTT/loss/resolution in the stats panel.
- Stop all tracks on leave/unload (`localParticipant` disconnect + track.stop()).

## Validation & abuse limits (server)

- Names: string, trimmed, ≤24 chars, default `Guest`; strip control chars
  **and Unicode bidi/zero-width/format chars** (e.g. U+200B–200F,
  U+202A–202E, U+2060–2064, U+FEFF) from names.
- **Failed-join limiter (cross-reconnect):** per-IP bucket — max 10 failed
  token attempts per 5 min, then 429 with backoff; plus per-room cap
  20 failed attempts/hour. Counters keyed in memory server-side (per-socket
  limits alone do not protect a PIN — attackers reconnect).
- Token endpoint rate limit (successful issuance too): sane per-IP cap
  (e.g. 30/min) — it mints credentials.
- Malformed JSON/body, wrong types, oversized bodies (cap request body,
  e.g. 16 KB on `/token`) → 400/403 generic errors; server never crashes.
- Never log: tokens, PINs, chat text, SDP/data contents. Log counts and
  error codes only.

## Roles & limits recap

- Max 8 total participants/room. In-memory rooms/PIN registry only; nothing
  to disk/DB/localStorage. No analytics/third-party scripts/fonts.
- TURN (coturn, REST short-lived credentials from env secrets) is required
  for internet/NAT traversal and is post-demo hardening; STUN/loopback is
  acceptable for the local demo (see `docs/RESEARCH.md` security section).
- Served pages should include
  `Permissions-Policy: camera=(self), microphone=(self), display-capture=(self)`.
