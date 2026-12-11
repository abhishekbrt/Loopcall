# LoopCall signaling protocol v0.1 (mesh first)

Contract for backend/frontend workers. Media flows peer-to-peer over WebRTC
(DTLS-SRTP encrypted by the browser). The server only relays signaling + chat;
it never sees media. The Stage-1 research spike may propose an SFU (LiveKit)
revision of this protocol — changes go through a docs PR + reviewer approval
before workers implement against them.

## Transport & URLs

- One Node server (`server.js`), `PORT` env (default 3000), host `0.0.0.0`.
- HTTP: `GET /` landing (create room / join with code), `GET /r/:roomId` serves
  the same client app (SPA fallback), static files from `public/`.
- WebSocket: same port, path `/ws`, JSON text messages.
- Room ids: crypto-random, **12 chars** `[a-z0-9-]` (~62 bits, server
  generates on `create`; client-chosen vanity ids are rejected/length-enforced).
  Rooms live in memory only, deleted when empty. Max peers per room: 8
  (mesh warning above 6). Local dev note: use `PORT=3001` on this box
  (3000 is occupied by an unrelated app).

## Client → Server

```json
{ "type": "create", "name": "Alice" }
{ "type": "join",   "roomId": "abc123xy", "name": "Bob", "pin": "optional" }
{ "type": "leave" }
{ "type": "signal", "to": "peerId", "data": { "...opaque RTC payload..." } }
{ "type": "chat",   "text": "hello" }
{ "type": "reaction", "emoji": "👍" }
{ "type": "hand",   "raised": true }
{ "type": "media-state", "audio": true, "video": false, "screen": false }
{ "type": "ping",   "t": 123 }
```

## Server → Client

```json
{ "type": "joined", "selfId": "p3", "roomId": "abc123xy",
  "peers": [ { "id": "p1", "name": "Alice", "audio": true, "video": true, "screen": false, "hand": false } ] }
{ "type": "peer-joined", "peer": { "id": "p4", "name": "Carol", "audio": true, "video": true, "screen": false, "hand": false } }
{ "type": "peer-left", "id": "p4" }
{ "type": "peer-updated", "peer": { "id": "p3", "name": "Bob", "audio": false, "video": true, "screen": false, "hand": true } }
{ "type": "signal", "from": "p1", "data": { "...opaque..." } }
{ "type": "chat", "id": "c9", "fromId": "p1", "fromName": "Alice", "text": "hello", "ts": 1712345678000 }
{ "type": "reaction", "fromId": "p1", "fromName": "Alice", "emoji": "👍" }
{ "type": "hand", "fromId": "p1", "raised": true }
{ "type": "pong", "t": 123 }
{ "type": "error", "message": "room not found" }
```

- `create` → server picks roomId, replies `joined` with it (client updates URL to `/r/<roomId>`).
- `signal.data` is opaque to the server (SDP offer/answer or ICE candidate); relay only to `to` in same room.
- Presence (`audio/video/screen/hand`, name) is informational UI state, broadcast as `peer-updated`.
- Chat: server assigns `id`/`ts`, keeps last 100 messages per room in memory,
  replays them to a joiner inside `joined` as `history: [...]` (optional field).
- Validation: names trimmed ≤24 chars (default `Guest`), chat ≤500 chars,
  control chars stripped, unknown/malformed messages → `error`, socket stays open.
  WebSocket frame cap ~64 KB; per-socket token buckets (chat burst ~10 then
  1/s; signal ~60–120/min); disconnect repeat flooders. Clients MUST render
  names/chat/emoji with `textContent` only (never `innerHTML`) — server
  validation alone is not the XSS defense. PIN: if a room was
  created with `pin`, `join` must match (compare in constant time-ish; document limits).

## WebRTC mesh rules (client)

- Full mesh: existing peers create offers to the newcomer (or newcomer offers to
  all — pick one, apply consistently, handle glare/perfect-negotiation basics).
- ICE restart on `disconnected`/`failed` with backoff; re-signal via `signal`.
- Replace-track for screen share (don't renegotiate whole call): `sender.replaceTrack`.
- `getUserMedia` constraints: `echoCancellation/noiseSuppression/autoGainControl: true`;
  degrade audio-only if camera fails; never publish before explicit Join click.

## Evolution path

SFU revision (LiveKit/mediasoup) would replace `signal` relay mechanics with
room/token publish-subscribe while keeping the same URL/UX surface. Decision
in `docs/ARCHITECTURE.md` after the Stage-1 spike (deadline: minute ~35).
