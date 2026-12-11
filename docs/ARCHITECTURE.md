# Architecture decision gate (Stage 1)

Status: **LiveKit spike running** (timebox ~25 min, deadline ~35 min after
kickoff; partial pass = fail). Research synthesis: `docs/RESEARCH.md`.
Verdict rule: spike PASS → build on LiveKit (PROTOCOL v0.2); any stall →
mesh PROTOCOL v0.1 unchanged. mediasoup rejected for this timebox.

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

## Spike gate (go/no-go, timeboxed)

- [ ] LiveKit server binary runs on this box, serves a room, 2 browser clients
      publish/subscribe fake-media video. *(spike in progress)*
- [ ] If spike passes comfortably → SFU build path for Stage 2+.
- [ ] If spike stalls → mesh path (PROTOCOL v0.1) with SFU as documented roadmap.

## Cross-cutting requirements (either path)

- STUN + TURN (coturn) for NAT traversal; credentials via env, short-lived.
- HTTPS (or localhost) required for camera/mic in browsers.
- Unguessable room ids, optional PIN, input validation, rate limiting.
- Evals: 2- and 3-client Playwright fake-media calls, first-frame timing,
  permission-denied paths, stats panel data (`getStats`).
