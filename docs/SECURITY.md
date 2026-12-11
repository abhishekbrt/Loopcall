# LoopCall security model

Condensed from the Stage-1 security findings in `docs/RESEARCH.md`
("Security/network findings", by @research-sec) plus what the code in
this repo actually implements today (`server.js`, `public/app.js`,
`PROTOCOL.md` v0.2). Items are labelled **implemented** (present in code,
verifiable in the cited file) or **roadmap/checklist** (not implemented;
required before any public exposure). Nothing here claims LoopCall is
production-hardened — it is a localhost demo until the checklist at the
bottom is done.

## Threat model (short)

From RESEARCH: on the earlier mesh design, media was DTLS-SRTP
peer-to-peer (relays/signalling see ciphertext + metadata; a malicious
signalling server could MITM SDP, so it is trusted). On the adopted
**SFU design, LiveKit terminates DTLS-SRTP per hop** — the self-hosted
server operator can access media in memory. End-to-end encryption
(E2EE) is not enabled in this PROTOCOL v0.2 build (optional LiveKit
E2EE is roadmap/post-MVP — see Honest gaps). Chat/signalling data is
plaintext to the SFU. Peers can always record locally what they see/hear; no software
can prevent that. Room links are bearer credentials: anyone holding the
link (and PIN, if set) can join as any display name.

## What's protected (implemented)

Media in transit:

- **DTLS-SRTP between each participant and the SFU** (WebRTC via
  LiveKit) — media is encrypted on the wire hop-by-hop. Honest boundary:
  the SFU decrypts in memory per hop (see Gaps).
- Camera/mic/screen capture only **after explicit user action** in the
  lobby ("Enable camera & mic" preview is local only; nothing is
  published until "Join call"). All tracks stopped on leave/unload.

Rooms and tokens (`server.js`):

- **Server-minted 12-char room ids** `[a-z0-9]`, crypto-random
  (`crypto.randomInt` per character in `mintRoomId`), ~62 bits per
  `PROTOCOL.md`. Client-chosen/vanity ids are rejected: join only works
  for an id minted by this server process and not yet expired.
- **Optional room PIN (4–8 digits)**: stored only as a salted
  `crypto.scryptSync` hash (16-byte random salt, 64-byte hash) keyed by
  room id in memory; verified with `crypto.timingSafeEqual`. Never
  stored plaintext, never logged. A non-empty malformed PIN on create is
  rejected (400) rather than silently creating an unprotected room.
- **Generic errors**: unknown room, wrong PIN, malformed room id, and
  full room all return the same `403 {"error":"room not found or PIN
  wrong"}` — the endpoint does not distinguish them (`GENERIC_403`).
- **Token TTL 2 h** (`TOKEN_TTL`), room registry expiry 2 h
  (`ROOM_TTL_MS`); grants are least-privilege for the client
  (`roomJoin`, publish/subscribe/data/metadata-update on that one room).
  Identity is `sanitizedName-<4 random hex>`; display name is a token
  claim, not an authenticated account (see Gaps).
- **Max 8 participants/room enforced at token issuance** via LiveKit
  `RoomServiceClient.listParticipants`; if LiveKit is unreachable the
  join is refused (502) without minting — fail-closed.
- **Rate limiting (in-memory, per PROTOCOL v0.2)** — implemented
  constants in `server.js`: failed joins 10 per 5 min per IP and 20 per
  hour per room → `429`; successful token issuance 30 per min per IP →
  `429`. (The 10th failure still returns the generic 403; the next
  attempt is 429.)
- **Body cap**: `POST /token` bodies over **16 KB** are drained and
  rejected (400); malformed JSON / wrong types → generic 400. Static
  file serving resolves paths inside `public/` only (traversal → 404);
  `/r/:roomId` serves the SPA only for well-formed 12-char ids.
- **Fail-closed LiveKit config**: setting only one of
  `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` is a fatal startup error; with
  neither set, the dev placeholder (`devkey`/`secret`) is accepted
  **only** when `LIVEKIT_URL` hostname is `localhost`/`127.0.0.1`/`[::1]`
  — a non-loopback URL without real keys refuses to start. (The inverse
  direction is the operator's job: the app cannot know whether the
  *LiveKit server process* itself was started with `--dev` and its
  placeholder keys — see checklist.)
- **Response headers**: `Permissions-Policy: camera=(self),
  microphone=(self), display-capture=(self)` and
  `X-Content-Type-Options: nosniff` on every response.

Client rendering (`public/app.js`):

- **All user-controlled strings rendered with `textContent` only** —
  no `innerHTML` in `public/` (verified by grep in the PR #2 review,
  S5 in `docs/EVAL_RESULTS.md`, which also live-tested a `<script>`
  chat payload rendering as literal text). Server length limits are
  treated as necessary, not sufficient.
- **Name sanitisation**: control chars and Unicode bidi/zero-width/
  format chars stripped server-side, trimmed, ≤24 code points,
  default `Guest`.
- **Data-message validation on receive**: chat text must be a string
  ≤500 chars (`CHAT_MAX_CHARS`); reactions must be in the fixed
  allow-list; hand `raised` must be boolean; unknown kinds and
  malformed packets dropped (live-tested in PR #2, see EVAL_RESULTS §3).
  **Sender identity always comes from the authenticated LiveKit
  participant, never from a client-supplied sender field** — a spoofed
  `sender` in a packet is ignored (PR #2 reviewer, `public/app.js:901`
  at that revision).
- Name/PIN kept in JS memory only — never `localStorage` (app.js header
  comment; in-memory rooms only, nothing to disk/DB).

Logging / privacy:

- **No content logging in our server**: tokens, PINs, chat text, SDP and
  data contents are never logged; failure logs emit only the error
  `name`/`code` (e.g. `token mint failed: <name|code>`). Client warnings
  likewise log only error names. (LiveKit `--dev` itself is "extremely
  chatty" per the test harness — see checklist for production logging.)
- No analytics / third-party scripts or fonts in the served pages.

## Honest gaps (known, not hidden)

- **SFU operator can access media.** DTLS-SRTP terminates at LiveKit per
  hop; whoever runs the SFU can decrypt media in memory. **E2EE is not
  enabled in this v0.2 build** (the SFU terminates DTLS-SRTP per hop;
  optional LiveKit E2EE is roadmap — `PROTOCOL.md` v0.2: “Optional E2EE
  is post-MVP”).
  Never claim "the server never sees media" on this path.
- **Chat is plaintext to the server(s).** Chat/reactions/hand ride
  LiveKit reliable data packets on topic `loopcall`: the self-hosted
  LiveKit operator sees them, and there is no chat history (packets are
  not buffered/replayed — a disconnected client misses messages). Our
  Node server does not relay chat content, but it does see name/PIN on
  `POST /token` — over plain HTTP that is only safe on loopback (see
  checklist: HTTPS everywhere before exposure).
- **IP visibility.** The SFU operator sees participant IPs (needed for
  media routing), as does our token endpoint (rate-limit keys are the
  socket remote address). In the superseded mesh design peers would
  also have learned each other's public IP via ICE; on the SFU path
  media goes participant↔SFU, so peers are not handed each other's IPs
  by our code — but do not overclaim beyond that. TURN, when added,
  shifts relay visibility to the TURN operator (see RESEARCH coturn
  notes); a relay-only privacy mode does not exist in this codebase.
- **Dev credentials are placeholders.** `devkey`/`secret` are public
  knowledge. The app fail-closes for non-loopback LiveKit URLs, but a
  `--dev` LiveKit reachable from anywhere (or a loopback URL that is
  actually port-forwarded) is still a known-key deployment. Loopback-only
  is a deployment property, not just a config default.
- **PIN entropy is low by design** (4 digits ≈ 13 bits per RESEARCH;
  8 digits more). Throttling + generic errors slow online guessing, but
  a shared room PIN is not per-user auth: no accounts, no identity
  proofing, no revocation, no host/kick controls. Anyone with link+PIN
  joins and can claim any display name (sanitised, but self-asserted);
  anyone in the room can publish screen share (`canPublish: true` for
  joiners). Impersonation within a room is possible by design of
  name-only joining.
- **NAT/TURN is not implemented.** No TURN URLs/credentials are wired in
  `server.js`/`public/app.js` (`.env.example` reserves the variable
  names only). Loopback/STUN-class connectivity is all that is proven;
  symmetric/CGNAT NAT traversal will fail (RESEARCH). The quick-start
  demo therefore works on one machine, not across the internet.
- **In-memory state = availability limits.** Rooms/PIN registry and
  rate-limit buckets live in one process: restart drops all rooms, and
  multiple app instances would not share the registry (join tokens are
  only minted for rooms this process minted). Horizontal scaling
  requires a shared store — future work, with the same secrecy rules.
- **Proxy/XFF handling is deliberately minimal — and a trap.** Rate
  limiting keys on `req.socket.remoteAddress`; `X-Forwarded-For` is
  **not** trusted or read. Directly exposed, that is spoof-resistant.
  Behind a reverse proxy it collapses: every client shares the proxy's
  IP bucket (one abusive client can 429 everyone; per-room limits still
  apply). Do not "fix" this by trusting XFF blindly — see checklist.
- **Browser coverage.** Evals are Chromium + fake media only. Safari
  (historically missing `getDisplayMedia` on some platforms; the client
  feature-detects and disables Share when absent) needs a manual pass
  before any Safari support claim (RESEARCH).

## Before any public deployment — checklist

From RESEARCH "Must-fix before any public link", mapped to this codebase.
**Do not expose a public link until every item is done and tested.**

- [ ] **HTTPS + `wss://` end-to-end**, proven on a real second device
      (getUserMedia/getDisplayMedia exist only in secure contexts;
      HTTPS pages must use `wss://`). Redirect/cleartext HTTP token
      posts (name/PIN) are unacceptable outside loopback.
- [ ] **TURN via coturn, REST-API auth only**: `use-auth-secret` with the
      secret from env only; short-lived credentials
      (`username = exp:user`, `credential = base64(HMAC-SHA1(secret,
      username))`, ~1 h per RESEARCH), minted only after a successful
      room join and rate-limited — never static creds in page JS (that
      is a public open relay).
- [ ] **coturn hardening**: `denied-peer-ip` for loopback, RFC1918,
      CGNAT 100.64.0.0/10, link-local incl. metadata 169.254.0.0/16, multicast,
      ULA/link-local v6; `no-multicast-peers`; non-zero `user-quota` /
      `total-quota`; **patched coturn**; firewall the relay port range
      (`min-port..max-port`) — forgetting that range is the #1 TURN
      failure (RESEARCH). Plain `turn:` media remains DTLS-SRTP
      encrypted, but metadata/IP exposure still applies.
- [ ] **Override all dev keys**: LiveKit secret **32+ characters**,
      random, env/secret-manager only, rotated if ever committed;
      `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` set together (the app
      already refuses partial config and non-loopback fallback). Run
      LiveKit **without** `--dev` in production and firewall
      7880/7881/7882 to only the intended exposure. `.env` stays
      gitignored; `.env.example` placeholders must never reach prod.
- [ ] **Keep (and re-verify) the implemented limits**: 12-char
      server-minted rooms, PIN scrypt + generic 403s, failed-join
      10/5 min per IP + 20/h per room and success 30/min per IP,
      each resulting in 429 past the limit, 16 KB `/token` body cap, 8-participant cap at
      issuance, 2 h token TTL. Add edge/WAF limits in front; confirm
      limits still trigger correctly in the real topology (next item).
- [ ] **Proxy/XFF decision made explicitly**: either expose the app
      directly (socket-address limiting as implemented), or terminate
      at a trusted proxy that sets XFF and configure the app/edge to
      key limits on the *real* client IP only from that trusted hop.
      Document which; test that one abusive client cannot 429 the
      whole user base nor spoof another IP's bucket.
- [ ] **Safari manual pass**: real-device Safari (macOS + iOS) join,
      mute/camera, screen-share-absent behaviour, audio-only degrade —
      Chromium evals do not cover Safari.
- [ ] **Pen-test basics before launch**: fuzz `POST /token` (malformed
      JSON, wrong types, oversized bodies, missing/extra fields);
      brute-force a PIN room and confirm throttle + generic errors;
      enumerate room ids; XSS payloads in name/chat/emoji (must render
      as text); malformed data-packet injection (PR #2 probed several —
      repeat in prod config); static-path traversal; TURN open-relay
      tests (unauthenticated, expired, and quota-exceeding TURN
      allocations must fail); TLS/header scan; dependency audit
      (`livekit-client` vendored copy + `livekit-server-sdk` are pinned
      in `package.json`/`package-lock.json` — keep them patched);
      log review confirming no tokens/PINs/chat/SDP are emitted by app
      **or** LiveKit at production verbosity.
- [ ] **Operate honestly**: publish that the SFU operator can access
      media, chat has no history, and names are self-asserted; decide
      retention for LiveKit/request logs (IPs, timestamps) and state it.
      Revisit E2EE only as a designed feature — do not bolt on claims.

Acceptable localhost demo (RESEARCH): STUN/loopback only, `--dev`
placeholder keys on loopback, short-lived trusted server only. That is
exactly what the quick start in `README.md` does — and all it does.
