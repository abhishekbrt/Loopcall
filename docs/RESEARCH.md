# Stage-1 research synthesis

Sources: Exa web research 2026-12-11 (vendor docs preferred). Full reports
were produced by @research-arch, @research-ux, @research-sec; this file is
the orchestrator's condensed integration. Key source families: LiveKit docs
(self-hosting, ports, tokens/grants, data packets, simulcast, encryption),
mediasoup docs (design/FAQ/install), MDN (getUserMedia, secure contexts,
WebRTC protocols, getDisplayMedia), coturn `turnserver.conf`, Zoom support
KBs (browser join KB0059553, free-tier limit KB0067966), Whereby/Daily docs.

## Decision: LiveKit spike first, mesh fallback, no mediasoup

- **LiveKit spike (hard cap ~25 min, deadline ~35 min from kickoff):** pinned
  `livekit_1.14.0_linux_amd64.tar.gz` (21 MB, no Docker/Redis), `./livekit-server --dev`
  (loopback, ports 7880/tcp + 7881/tcp + 7882/udp), Node token endpoint
  (`livekit-server-sdk`, grants roomJoin/canPublish/canSubscribe/canPublishData/
  canUpdateOwnMetadata), minimal client (`livekit-client`, copy dist into
  `public/vendor/`, `Room({adaptiveStream:true, dynacast:true})`).
  **PASS = all of:** binary stays up on those ports; JWT grant room matches;
  two fake-media Chromium clients publish/subscribe to each other
  (`readyState>=2`, `bytesReceived>0`); mute toggle reflected remotely;
  join→first-remote-frame <5 s on-box (record actual). Partial pass = fail.
- **Fallback triggers (any one → mesh PROTOCOL v0.1 unchanged, no overtime):**
  binary won't start/bind 7882 in 5 min; token loop unresolved in 10 min;
  client dist won't serve without a bundler (ESM + UMD both fail); remote
  tracks don't flow on loopback; clock exceeds cap. Do NOT spend the budget on
  `rtc.ips`/TURN/TLS networking during the spike.
- **mediasoup rejected for this timebox:** install is fine (prebuilt worker),
  but it provides no signaling/room layer — app must hand-roll transports,
  produce/consume/resume lifecycle, and add a bundler (180–300+ min estimate).
- **Topology caveat:** verdict assumes browsers on this box (localhost).
  Internet-wide joining needs public UDP/TURN/TLS for either path — post-MVP.

### Mesh numbers (why mesh is fallback, not choice, if LiveKit works)

At 720p30 ≈1.5 Mbps (mesh planning figure, excl. overhead) + audio 0.05 Mbps
per stream: per-peer upload = (n−1)×1.55 Mbps → 4 peers 4.65, 6 peers 7.75,
8 peers 10.85 Mbps; mesh dies on uplink first. SFU figures use LiveKit's
preset ladder **including overhead** (h720 1.7 Mbps for nominally the same
720p30) — different sources/targets, hence 1.5 vs 1.7 at the top layer.
Publisher uplink flat ≈2.36 Mbps (h720 1.7 + h360 0.45 + h180 0.16 + audio,
less with dynacast) — SFU wins from n=3. AdaptiveStream example: 25 peers
subscriber download drops from ~45 Mbps (unadapted) to ~4 Mbps (adapted).

### If LiveKit passes → PROTOCOL v0.2 deltas

- `join/create/signal` WS messages deleted. **Adopted room-id model:
  server-minted only** — `POST /token {name,pin?}` (create) returns
  `{roomId,url,token,identity}` with a fresh crypto 12-char id; join uses
  `POST /token {roomId,name,pin?}` against that id. Client-chosen vanity ids
  rejected, preserving the ~62-bit entropy invariant (PROTOCOL v0.2).
- Chat/reactions/hand via reliable `publishData` topic `loopcall`. **No chat
  history replay** (data packets aren't buffered) — v1 accepts this.
- Presence/media-state/hand derive from track publications + attributes.
- Copy change: SFU terminates DTLS-SRTP per hop — server *can* access media.
  Never claim "server never sees media" on this path. E2EE is post-MVP.
- Peer cap = **8 total participants**: token endpoint checks participant
  count (<8) before minting a join token; at/over cap it refuses issuance.

## Product/UX findings (@research-ux)

- Zoom browser-join friction is documented: invite → app popup → Cancel →
  hidden "Join from your browser" → allow → name → Join (≥5 actions), plus
  host-account and E2EE/host-setting conditions; free tier ends at 40 min.
  LoopCall differentiation: click link → name → Join (1 in-app click +
  browser permission prompt, counted separately in evals).
- Feature matrix (tied to TEAM.md cut list):
  - **MUST:** join-by-link/no account, lobby (name + self-preview + permission
    copy), camera/mic publish, persistent one-click mute/camera + Leave,
    grid with name labels + self-view PiP (mirrored local only), chat,
    copy-invite button, reconnect banner + ICE restart/backoff (keep last
    frame), permission-denied guidance per error type + audio-only degrade.
  - **SHOULD:** screen share (`getDisplayMedia` + replaceTrack-equivalent;
    copy: "tab/window audio when your browser offers it" — never promise
    system audio), active-speaker ring WITHOUT re-sorting tiles (stable join
    order), reactions, hand-raise, audio-only mode, `getStats` panel
    (bitrate/RTT/loss/resolution), browser-safe keyboard shortcuts (disabled
    while typing, `?` help), optional room PIN instead of waiting room.
  - **DROP (3h):** cloud recording, PSTN, webinar mode, virtual backgrounds,
    breakout rooms, waiting-room queue, accounts/calendar/persistent rooms,
    live captions (honest post-MVP accessibility debt; MVP mitigates via
    text chat + aria-live announcements).
- Pro-feel details: talking-while-muted hint, join/leave toasts (aria-live,
  throttled), screen-share "You're sharing" pill + track `ended` handling,
  `contentHint` detail/motion, mobile grid 2×2 at ~375px, 100dvh shell.
- Accessibility floor: real `<button>`s with `aria-pressed` and action labels,
  visible `:focus-visible` rings, keyboard-reachable toolbar, not-color-only
  states (icon+text), ≥4.5:1 text on scrims over video, `prefers-reduced-motion`.

### Evaluation metrics (definitions for @worker-qa; no results yet)

Report median/p95 over N≥20 fresh-context runs, rig described (machine,
browser, localhost vs LAN, fake vs real media). Never claim WAN superiority
over Zoom from localhost numbers.
1. Clicks-to-join from pasted `/r/:roomId` (browser prompt counted separately).
2. Join→first-remote-frame ms (`requestVideoFrameCallback`/`readyState>=2`),
   self-preview timed separately; suggested publish gate median <2 s warm.
3. Cold page weight: encoded bytes (CDP Network) for document+CSS+JS+fonts.
4. No-account join: fresh profile, name only, no auth calls/cookies.
5. Two-client E2E both directions: frames, chat round-trip, media-state,
   screen share visibility, leave propagation.
6. Reconnect recovery: fault-inject offline ~3 s → banner ≤~500 ms, no reload,
   media restored or clean error after backoff budget.
7. No built-in time limit: code evidence (no duration timer; rooms die with
   process — say so).

## Security/network findings (@research-sec)

- **NAT/TURN:** STUN alone fails behind symmetric/CGNAT NAT. coturn:
  3478 udp/tcp (+5349 TLS optional), relay range `min-port..max-port` MUST be
  firewalled (forgetting it is the #1 TURN failure). Use coturn REST API
  (`use-auth-secret`, secret env-only) minting short-lived credentials
  (`username = exp:user`, `credential = base64(HMAC-SHA1(secret, username))`,
  ~1h), gated by successful room join + rate-limited — minted credentials in
  page JS would be public relay abuse.
- **Open-relay mitigations:** auth required; `denied-peer-ip` for loopback,
  RFC1918, CGNAT 100.64/10, link-local incl. metadata 169.254/16, multicast,
  ULA/link-local v6; `no-multicast-peers`; non-zero `user-quota`/`total-quota`;
  patched coturn. Plain `turn:` media is still DTLS-SRTP encrypted end-to-peer.
- **Secure context:** `getUserMedia`/`getDisplayMedia` exist only on HTTPS or
  `http://localhost`/`127.0.0.0/8`/`[::1]` — a LAN IP page loads but has no
  `mediaDevices`. Feature-detect; lobby copy must say "HTTPS or localhost".
  HTTPS pages must use `wss://` (mixed content).
- **Rooms:** server-generated **12-char** ids (~62 bits); client-chosen vanity
  ids rejected/length-enforced off-localhost. 4-digit PIN (~13 bits) only with
  server throttling + generic errors. Max-peers enforced server-side; `signal.to`
  must be same-room; WS frame cap 16–64 KB; per-socket token buckets
  (chat burst ~10 then 1/s; signal ~60–120/min); disconnect repeat flooders.
- **XSS:** render names/chat/emoji with `textContent` only — never `innerHTML`
  (server length limits are necessary, not sufficient). Strip bidi/zero-width
  chars in names.
- **Threat model (short):** mesh media is DTLS-SRTP peer-to-peer (relays and
  signaling see ciphertext+metadata; a malicious signaling server could MITM
  SDP, so it's trusted); SFU decrypts in memory per hop (operator sees media);
  no E2EE by default on either path; chat/signaling plaintext to server;
  peers can always record locally; mesh peers learn your public IP via ICE
  (offer relay-only privacy mode post-MVP).
- **Privacy checklist:** in-memory rooms only; never log SDP/chat/names/creds
  (counts/error codes only); no analytics/third-party scripts; camera/mic
  only after explicit Join click; stop all tracks on leave; visible
  screen-share/recording indicators; `Permissions-Policy: camera=(self),
  microphone=(self), display-capture=(self)` response header.
- **Browsers:** standard promise APIs only; `playsinline` on videos;
  feature-detect `getDisplayMedia` (historically absent iOS Safari/Android);
  Chromium Playwright evals do not cover Safari — manual Safari pass required
  before claiming Safari support.
- **Must-fix before any public link:** HTTPS+wss proven on a real second
  device; coturn REST auth + denied ranges + quotas + patched coturn;
  12-char ids + join/PIN throttling; textContent-only rendering; no content
  logging. **Acceptable localhost demo:** STUN-only, static demo TURN cred,
  no PIN, short-lived trusted-LAN server only.
