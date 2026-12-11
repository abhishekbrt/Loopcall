# Architecture decision gate (Stage 1)

Status: **DECIDED — LiveKit** (spike PASS, 2026-12-11, ~2 min wall clock).
Build path: PROTOCOL v0.2 in `PROTOCOL.md`. Research synthesis:
`docs/RESEARCH.md`. Mesh v0.1 was the fallback and is superseded;
mediasoup rejected for this timebox.

## Candidates

1. **Hand-rolled mesh WebRTC + WebSocket signaling** (PROTOCOL.md v0.1)
   - Pros: zero external services, runs anywhere `node server.js` runs,
     demonstrable in the 3h window, media is truly peer-to-peer encrypted.
   - Cons: O(n²) connections; quality degrades >4–6 peers; sender uploads per peer.
2. **Self-hosted LiveKit SFU** (open-source WebRTC SFU, single Go binary)
   - Pros: Zoom-class scaling, simulcast, client SDKs, proven.
   - Cons: extra server process to run/configure (keys, TURN), less
     "we built it" learning, demo depends on that binary running on the box.
3. **mediasoup SFU** — powerful but lowest-level; too much to hand-roll in 3h.

## Spike gate (go/no-go, timeboxed) — OUTCOME: PASS

PASS required **all of** (partial pass = fail): binary stays up on
7880/tcp + 7881/tcp + 7882/udp; token JWT grant room matches; two fake-media
Chromium clients publish/subscribe with remote `readyState>=2` and
`bytesReceived>0` both ways; mute toggle reflected remotely;
join→first-remote-frame <5 s recorded.

Evidence (spike run, livekit-server 1.14.0, livekit-client 2.26.3,
livekit-server-sdk 2.20.2, system Chrome + playwright-core fake media):
all criteria passed — remote audio+video both ways (video 320px,
readyState 4, bytesReceived growing), `TrackMuted` reflected within ms,
data chat round-trip <300 ms, first remote frame Bob 381 ms / Alice 991 ms.
→ Build on LiveKit (PROTOCOL v0.2). Fallback triggers (if it had stalled:
binary/bind failure, token loop >10 min, client dist unservable, tracks not
flowing on loopback, clock cap) were not hit.

## Cross-cutting requirements (either path)

- STUN + TURN (coturn) for NAT traversal; credentials via env, short-lived.
- HTTPS (or localhost) required for camera/mic in browsers.
- Unguessable room ids, optional PIN, input validation, rate limiting.
- Evals: 2- and 3-client Playwright fake-media calls, first-frame timing,
  permission-denied paths, stats panel data (`getStats`).
