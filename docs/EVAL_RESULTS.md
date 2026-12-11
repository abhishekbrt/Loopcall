# LoopCall eval results (Stage 4)

Measured results collected during Stages 1–3, recorded here at Stage 4.
**No new measurements were run for this document** — every number below is
copied from an existing evidence source and cited to it, so a reviewer can
spot-check each one. Where a source reports a value qualitatively, this
file says so instead of inventing precision.

## Evidence sources

| # | Source | What it is |
|---|---|---|
| S1 | `docs/ARCHITECTURE.md` — "Spike gate (go/no-go…) — OUTCOME: PASS" | Stage-1 spike record (2026-12-11): livekit-server 1.14.0 `--dev`, livekit-client 2.26.3, livekit-server-sdk 2.20.2, system Chrome + playwright-core fake media |
| S2 | PR #1 body — <https://github.com/abhishekbrt/Loopcall/pull/1> | Author's report of the Stage-2 gate: **3 consecutive runs, all PASS 14/14** |
| S3 | PR #1 reviewer comment — <https://github.com/abhishekbrt/Loopcall/pull/1#issuecomment-7619497482> | Reviewer's independent rerun in a clean clone (`npm ci && npm test`): **14/14 PASS, exit 0**, with per-check timings |
| S4 | PR #2 body — <https://github.com/abhishekbrt/Loopcall/pull/2> | Author's exploratory headless-Chrome **smoke** of Stage-3 features (explicitly *not* a committed test; the Stage-2 suite was not re-run in that PR) |
| S5 | PR #2 reviewer comment — <https://github.com/abhishekbrt/Loopcall/pull/2#issuecomment-7619771439> | Reviewer's independent live re-test of Stage-3 features, including malformed-packet injection via a raw third LiveKit client |
| S6 | PR #6 body + reviewer comment — <https://github.com/abhishekbrt/Loopcall/pull/6>, <https://github.com/abhishekbrt/Loopcall/pull/6#issuecomment-7620920944> | Stage-7 baseline harness (`npm run perf`, `test/perf.mjs`): cold landing (N=10), token latency (N=50), paired joins (N=20), repeat visit (N=5); reviewer reran the full harness independently |
| S7 | PR #7 body + reviewer comment — <https://github.com/abhishekbrt/Loopcall/pull/7>, <https://github.com/abhishekbrt/Loopcall/pull/7#issuecomment-7621082538> | Static gzip + strong-ETag/304 caching (`server.js` only); worker before/after plus independent reviewer curl + perf rerun |
| S8 | PR #8 body + reviewer comment — <https://github.com/abhishekbrt/Loopcall/pull/8>, <https://github.com/abhishekbrt/Loopcall/pull/8#issuecomment-7621384574> | Frontend lazy LiveKit import, parallel join (import ∥ token), create-token reuse (`public/app.js` only); worker before/after + dynacast/parallel-publish experiments, plus independent reviewer rerun |

## Test rig (applies to S1–S5 unless noted)

- **Machine/network:** this dev box, **loopback only** — app + LiveKit SFU
  on the same host (`PORT=3001`, LiveKit 7880/tcp + 7881/tcp + 7882/udp).
  No LAN, no WAN, no real cameras/microphones, no NAT traversal involved.
- **Browsers:** system Chrome (headless) driven by `playwright-core`,
  fake-media flags (`--use-fake-device-for-media-stream`,
  `--use-fake-ui-for-media-stream`), `grantPermissions(camera, microphone)`.
- **Servers:** livekit-server **1.14.0** `--dev` (pinned binary,
  `scripts/setup-livekit.sh`); in S1/S5 the binary came from
  `/tmp/loopcall-spike/tools/livekit-server`, in S3 the harness's own
  lifecycle rules applied (tracked PIDs only; `:3000` untouched).
- **Definitions:** metric definitions are those in `docs/RESEARCH.md`,
  "Evaluation metrics" (report median/p95 over N≥20 fresh-context runs,
  rig described — see §4 for where recorded evidence does/doesn't meet
  that bar). **No WAN-superiority claim over Zoom is made from these
  localhost tests.**

---

## 1. Spike gate (Stage 1) — PASS

Source: S1 (`docs/ARCHITECTURE.md`). PASS required **all of**: binary stays
up on 7880/tcp + 7881/tcp + 7882/udp; token JWT grant room matches; two
fake-media Chromium clients publish/subscribe with remote
`readyState>=2` and `bytesReceived>0` both ways; mute toggle reflected
remotely; join→first-remote-frame <5 s recorded. Partial pass = fail.

| Criterion | Recorded result (S1) |
|---|---|
| Binary up on 7880/tcp, 7881/tcp, 7882/udp | Passed (S1: "all criteria passed") |
| JWT grant room matches | Passed (S1) |
| Two-way remote audio+video | Passed — video **320px**, `readyState` **4**, `bytesReceived` growing, both ways (S1) |
| Mute reflected remotely | Passed — `TrackMuted` reflected "within ms" (S1 wording; no exact ms recorded — qualitative) |
| Data chat round-trip | **<300 ms** (S1) |
| Join→first-remote-frame | **Bob 381 ms / Alice 991 ms** (S1 + `PROTOCOL.md` header, which repeats the same two values) |

Outcome recorded in S1: **PASS**, ~2 min wall clock; fallback triggers
(binary/bind failure, token loop >10 min, client dist unservable, tracks
not flowing on loopback, clock cap) were not hit. Note the spike's 320px
video is a spike-harness figure — the Stage-2 gate below used 640×480
fake-media previews; do not merge the two.

## 2. Stage-2 integration gate — 14/14 PASS

Source: S2 (author, 3 consecutive runs) and S3 (reviewer, one independent
clean-clone rerun). The harness (`test/integration.mjs`, `npm test`) boots
its own LiveKit + app on `:3001`, refuses occupied ports 7880/7881/3001 +
udp/7882, kills only PIDs it spawned (SIGTERM, SIGKILL after 5 s in S3's
reading of the harness), and requires on **both** sides: tile present +
`readyState>=2` + `videoWidth>0`, then a 1 s sample with decoded-frame
advancement (`getVideoPlaybackQuality().totalVideoFrames` delta >0) **and**
`currentTime` advancing >0.5 s (S3 §3).

### 2a. Author-reported ranges (S2, 3 consecutive PASS 14/14 runs)

| Check | Reported value |
|---|---|
| Room created from landing | 12-char room id |
| Lobby preview | live, **640×480** |
| Alice join→connected | **428 ms** |
| First remote frame, Alice-sees-Bob | **641–676 ms** from Bob's join (range over the 3 runs) |
| First remote frame, Bob-sees-Alice | **1451–1491 ms** (range over the 3 runs, as reported in S2) |
| Decoded frames | **+20 frames/s each direction** |
| Mute / leave | Alice mute → Bob's tile shows muted; Alice leave → tile removed on Bob, Alice back at landing |
| Errors | No `pageerror`/`requestfailed`; only favicon 404s |

### 2b. Reviewer rerun, per-check timings (S3, single clean-clone run)

Room in that run: `/r/3scdm57vjofm` (S3). Verbatim PASS lines:

| Check | Reviewer timing (S3) |
|---|---|
| `livekit-start` | port 7880 open in **252 ms** (spike binary) |
| `app-server-health` | `GET /health` 200 in **272 ms** |
| `alice-create-room-url` | `/r/3scdm57vjofm` lobby visible in **207 ms** |
| `alice-lobby-enable-media` | preview 640×480, `readyState=4` |
| `alice-join-call-connected` | join→connected **425 ms** |
| `bob-lobby-enable-media` | preview 640×480, `readyState=4` |
| `alice-remote-video-bob` | `readyState=4`, 640×480, first-frame **650 ms from Bob's join** (**1624 ms from Alice's**) |
| `bob-remote-video-alice` | `readyState=4`, 640×480, first-frame **1261 ms from Bob's join** |
| `remote-track-stats-live-frames` | Alice receives Bob: **+20 frames in 1.001 s**; Bob receives Alice: **+20 frames in 1.002 s** (the `bytesReceived` limitation is printed in-line by the check itself) |
| `alice-leave-propagates` | tile removed + Alice at landing, "within 3 ms poll" (S3 wording — a poll-interval observation, not a separately measured latency) |
| `cleanup-ports` | 7880/7881/3001 free, udp:7882 free, pre-existing `:3000` app untouched (same pid before/after, HTTP 200) |
| Summary | **14/14 PASS, exit 0**; 3× resource 404 (favicon class), zero `pageerror`/`requestfailed` |

S3 also viewed both screenshots (originals + rerun captures): full-tile
live fake-media video (green test pattern, different rotation per
side/run) plus live self-PiP — "not black or avatar-only tiles" (S3 §6).
The S2 author's 428 ms join→connected vs. S3's 425 ms, and the S2 ranges
vs. S3's single-run 650 ms / 1261 ms, are different runs of the same gate;
both are reported above as recorded, unsmoothed.

## 3. Stage-3 feature smoke — qualitative (chat / hand / reaction / share / stats / avatar)

Sources: S4 (author smoke) and S5 (reviewer live re-test). **Nothing in
this section was timed as a gate** except where a source prints a value;
items are marked **qualitative** unless a number is quoted from S4/S5.
The committed Stage-2 suite (`test/integration.mjs`) was **not re-run**
in PR #2 — S4 states its selectors were preserved but the suite "was not
re-run here", and S5 says the same of the reviewer run (equivalent
join/mute flows were exercised live instead). Stage-3 evidence is
therefore a live two-client smoke + code inspection, not a committed
automated gate.

| Feature | Evidence as actually reported | Kind |
|---|---|---|
| Avatar fix | S4: Alice sees Bob's live tile with `avatarHidden=true`, computed `display:none`. S5: live cycle — camera off → Bob's Alice-tile avatar re-shown (`vw=0`); camera on → `vw=640`, `avatarHidden=true`. Mechanism: `syncTileAvatar` hides whenever a video element is attached, regardless of `publication.isMuted` at attach (S4; S5 cites `public/app.js:497`) | Qualitative live observations (vw values quoted from S5) |
| Chat | S4: Alice sent `hello Bob <script>alert(1)</script>` → Bob unread badge `1` while closed; message received with sender/time after opening; rendered as literal text, no execution. S5: malformed injections dropped (non-JSON bytes, 600-char text, numeric text, unknown kind); a message with spoofed `sender:"Mallory"` was accepted as data but **sender identity is taken from the LiveKit participant — `parsed.sender` is never read** (`public/app.js:901` in S5); `<script>` payload rendered as literal text, no script element created; UI 600-char input arrives clipped to 500 | Qualitative (payload lengths are test inputs, not timings) |
| Reactions | S4: Bob sent 👍 → float appeared on Alice's Bob tile. S5: allow-list enforced on **receive** (`public/app.js:916`); `💀` produced no float live; per-sender float replaced (verified 🎉→🔥 on same tile). S4 describes the float replacing any existing one for that sender and auto-removing ~2.6 s — that ~2.6 s is the described UI behaviour in S4, **not a timed measurement** | Qualitative |
| Hand raise | S4/S5: Bob raised → ✋ badge live on Alice's remote tile; `aria-pressed=true` / "Lower hand" on Bob's button. Mechanism: `publishData` only (boolean-validated on receive), per S4/S5 | Qualitative |
| Screen share | S4: Alice's "You're sharing" pill visible; Bob received a separate `.tile.share-tile`, `videoWidth 960`, alongside Alice's camera tile. S5: native headless `getDisplayMedia` worked (no stub); Bob received a separate **960×540** share tile; DOM order `[camera, SHARE]` live; stop removes the remote tile live; `contentHint='detail'` attempted in try/catch | Qualitative (960×540 is the observed track size in S5) |
| Stats panel | S4: Alice's panel showed local + remote rows (640×480, ~20 fps, bitrate kbps, RTT/jitter) and, after sharing, an `Alice (you) · screen · 960×540` row. S5: ~1 s `getRTCStatsReport` polling, per-track try/catch; screen-share row present live as `Alice (you) · screen · 960×540 · 15 fps · bitrate …` (that **15 fps** is S5's observed screen-row value in his run; S4's ~20 fps refers to the camera rows in the author's run — different tracks/runs, both quoted as reported) | Qualitative, values as printed by the sources |
| Stage-2 regression | S4: `#btn-mic` click → `aria-pressed=true`. S5: Stage-2 mic-mute propagation re-verified live (Alice `aria-pressed=true` → Bob tile `data-muted=true`) | Qualitative |
| Leave/reset | S5: Bob leave → landing, chat 0 messages, hand `aria-pressed=false`; rejoin → empty chat, no stale hand badge. S4/S5: leave, failed-connect teardown, popstate-leave and initial load all run `resetCallStage3Ui` | Qualitative |
| Page errors | S4: no page errors (only favicon 404 console noise). S5: no page errors in either live run, excluding favicon 404 and expected WebSocket console noise after deliberately killing LiveKit in the disconnect probe | Qualitative |

## 4. Claims vs Zoom

Claims and metric definitions are from `docs/RESEARCH.md` ("Evaluation
metrics", definitions listed 1–7 there; the join-friction comparison is
from its "Product/UX findings" section, citing Zoom KB0059553 for the
browser-join flow and KB0067966 for the free-tier 40-minute limit).
Verdict key: **supported** = directly measured on the rig above;
**structural** = true by code/UI inspection, not by a timing measurement;
**not comparable** = the recorded evidence does not support a like-for-like
comparison (typically: localhost rig vs. Zoom's WAN product, or the metric
was never measured as defined).

**No WAN-superiority claim is made from these localhost tests.** Every
LoopCall number below is loopback, fake-media, this dev box (see rig).

| # | Claim (RESEARCH definition) | Metric definition | LoopCall measured result | Comparison basis | Verdict |
|---|---|---|---|---|---|
| 1 | Clicks-to-join from a pasted `/r/:roomId` link (browser permission prompt counted separately) | Count in-app actions to reach an in-call state; browser prompt separate | **Not click-counted in any eval.** By UI inspection (`public/index.html`/`app.js`): open link → lobby (name, PIN if set) → **Join call** (1 join submit); "Enable camera & mic" is an optional preview step before it. S2/S3 prove the flow completes in fresh contexts but report no click count | RESEARCH UX findings: Zoom browser-join documented as invite → app popup → Cancel → hidden "Join from your browser" → allow → name → Join (**≥5 actions**, KB0059553), plus host-account/E2EE conditions | **Structural** (UI inspection only; no measured click count, and LoopCall still has the lobby preview step — the honest claim is "one join action from the lobby", not "one click total") |
| 2 | Join→first-remote-frame time (self-preview timed separately; suggested publish gate median <2 s warm) | ms from join to first remote frame (`readyState>=2` / `requestVideoFrameCallback` per RESEARCH) | Spike (S1): Bob **381 ms** / Alice **991 ms**. Stage-2 (S2): **641–676 ms** and **1451–1491 ms** (3-run ranges). Stage-2 rerun (S3): **650 ms** from Bob's join (1624 ms from Alice's) and **1261 ms** from Bob's join. All observed values <2 s, but these are 1–3 runs, **not** the RESEARCH-defined median/p95 over N≥20 | No Zoom number measured or cited for this rig; Zoom's first-frame over real networks is a different rig entirely | **Supported for the recorded localhost runs only; not comparable** to Zoom/WAN, and not a median/p95 claim |
| 3 | Cold page weight | Encoded bytes (CDP Network) for document+CSS+JS+fonts | **Not measured** in S1–S5 (no byte counts reported anywhere in the sources) | — | **Not comparable** (unmeasured; no number claimed) |
| 4 | No-account join | Fresh profile, name only, no auth calls/cookies | Flow observed working in fresh/fake-media contexts in S2/S3/S4/S5 with display name only; by code inspection the only credential endpoint is `POST /token {name, pin?}` (`server.js`) — there is no account/auth endpoint. **No dedicated auth-call/cookie network audit is reported** in S1–S5 | Zoom browser-join conditions per RESEARCH (host-account/E2EE conditions, KB0059553) | **Structural + observed** in fresh contexts; the "no auth calls/cookies" sub-claim was not separately audited |
| 5 | Two-client E2E, both directions | Frames both ways; chat round-trip; media-state propagation; screen-share visibility; leave propagation | Spike (S1): audio+video both ways, data chat **<300 ms**, mute reflected. Stage-2 (S2/S3): two-way live frames (**+20 frames per ~1 s sample** each direction, S3), mute reflected, leave propagates. Stage-3 (S4/S5): chat, reaction, hand, share tile (960×540 in S5) and stats rows observed live both ways (§3) | Functional completeness on loopback only; no Zoom feature-parity timing implied | **Supported on the localhost rig** (each sub-item as cited in §1–§3); **not comparable** as a WAN/Zoom claim |
| 6 | Reconnect recovery | Fault-inject offline ~3 s → banner ≤~500 ms, no reload, media restored or clean error after backoff | **Not measured as defined.** S5's disconnect probe (deliberately killed LiveKit) observed qualitatively that stats kept updating during reconnecting with no crash, and filed a non-blocking nit that the `Disconnected` handler doesn't stop stats polling — no banner-timing or recovery-timing number is reported in S1–S5 | RESEARCH target (≤~500 ms banner) is a definition, not a Zoom measurement | **Not comparable** (unmeasured as defined; qualitative probe only) |
| 7 | No built-in time limit | Code evidence: no duration timer; rooms die with the process (RESEARCH wording) | By code inspection: the client/SFU session has no Zoom-free-tier-style 40-minute cutoff (`server.js`/`public/app.js` contain no call-duration timer). **Caveats from code:** rooms/token registry expire after **2 h** (`ROOM_TTL_MS`/`TOKEN_TTL` in `server.js` — implemented constants, not measurements) and all state is in-memory, so a server restart ends rooms immediately | Zoom free tier ends at 40 min (RESEARCH, citing KB0067966) | **Structural** — "no built-in 40-minute-style limit in the app logic" is supported by inspection; an unqualified "no time limit ever" would overclaim past the 2 h registry/token expiry |

## 5. Known limitations / failures observed

All items below are as recorded in the cited sources; nothing here is new
measurement.

- **Favicon 404.** No icon is served, so browsers log 404 resource errors:
  S2 ("only favicon 404s (no icon served)"), S3 (3× resource 404, favicon
  class; non-gating), S4/S5 (favicon 404 console noise excluded). Cosmetic;
  does not fail any gate. *Fix would be serving an icon — out of scope for
  the Stage-2/3 PRs as recorded.*
- **`bytesReceived` proxy in the Stage-2 harness.** The LiveKit `Room`
  object is module-scoped in `public/app.js` (not on `window`), so raw
  `bytesReceived` stats are not reachable from the page (S3 §3 quotes the
  harness probe: `globals=[] , track.getStats=null`). The gate therefore
  uses decoded-frame advancement + `currentTime` advancement over a 1 s
  sample as proxy evidence that bytes arrived and decoded, and **prints
  this limitation in its own PASS line** (S3 §3; also the `test/integration.mjs`
  header). The spike (S1) did record `bytesReceived` growing, via its own
  harness — the proxy limitation is specific to the committed Stage-2
  harness. Byte-count rates from Stage 2 should not be quoted.
- **Avatar-over-video bug (found in Stage 2, fixed in PR #2).** In the
  Stage-2 client, `attachTrackToTile` set `tile.avatarEl.hidden =
  !!(publication && publication.isMuted)`, so attaching a live unmuted
  track left the initials avatar visible over the video (S3 §7, citing
  `public/app.js:518` at that revision; S2's author report flags the same
  cosmetic issue). Media flowed underneath (frames + screenshots, S3).
  PR #2 fixed it via `syncTileAvatar` (S4 §1; S5 §2 live cycle quoted in
  §3 above). Recorded here so the Stage-2 screenshots' avatar overlay is
  not misread as a Stage-2 gate failure or confused with current code.
- **Talking-while-muted hint skipped (documented deviation).** S4 §7 and
  S5 §8: in vendored livekit-client 2.26.3, `LocalTrack.setTrackMuted`
  sets the underlying track's `enabled = !muted`, so a muted mic is
  silent at the source — a downstream AnalyserNode would read zeros (and
  server `audioLevel` likewise stays 0). Implementing it would require
  bypassing the SDK mute (sender-track replacement / second capture),
  which both sources judge not cheap/sound and privacy-negative. Skipped
  rather than shipped dead; the feature is absent, not broken.
- **Stage-3 smoke is not a committed gate.** S4 states the Stage-2 suite
  was not re-run in PR #2 and that full 2-client feature assertions
  (malformed-packet injection is S5's reviewer probe, reduced-motion,
  mobile viewport) were deferred to a QA PR; S5 confirms the suite itself
  was not re-run by the reviewer either. §3 above is therefore smoke +
  reviewer-probe evidence, weaker than §2's automated gate.
- **Reviewer non-blocking nits on PR #2 (S5, "follow-ups, not merge
  blockers"):** (1) `RoomEvent.Disconnected` handler doesn't stop stats
  polling / `resetCallStage3Ui` — during reconnecting the 1 s poll
  continues (observed live, no crash), and after a final disconnect it
  keeps firing caught exceptions until Leave/reload; (2) `setStatsOpen(true)`
  overwrites `state.statsTimer` without clearing first (unreachable via
  the current toggle UI); (3) a ScreenShare**Audio**-only publication
  detaches its audio but never destroys the share tile (unreachable from
  this app's own toggle). Recorded, not fixed in PR #2.
- **Harness leniencies noted by the Stage-2 reviewer (S3 §3, §8):** page/
  console errors are collected and printed but not themselves a gating
  check; the mute pass condition doesn't formally require the pre-mute
  `false` observation (it is printed). Non-blocking suggestions for a
  follow-up, listed here so §2's PASS is not over-read.
- **Chat has no history (by protocol design).** Data packets are not
  buffered/replayed (`PROTOCOL.md`): late joiners start with an empty
  chat and disconnected clients miss messages. S4/S5 confirm the panel
  copy states this. Limitation, not a failure.
- **Rig limits.** Everything above is one dev box on loopback with
  fake media in Chromium: no WAN/LAN/NAT, no real devices, no Safari
  (RESEARCH: Chromium Playwright evals do not cover Safari; manual pass
  required), no N≥20 median/p95 runs, no cold-page-weight measurement,
  no reconnect timing as defined in RESEARCH metric 6. See §4.

---

## 6. Stage 7 — performance

**No new measurements were run for this section (or for the docs PR that
added it)** — every number below is copied from S6–S8 and cited inline
to the PR body or reviewer rerun it came from. Where worker and reviewer
values differ, **both are shown and the reviewer rerun is treated as
preferred** (first in the §6b/§6c "after" columns and in §6d ranges),
per the Stage-7 docs brief.

**Rig caveat (applies to every Stage-7 number; S6, S7, S8):** this devbox,
loopback only, headless Chrome (software render), fake media
(640×480 @ ~20 fps, `--use-fake-device-for-media-stream` /
`--use-fake-ui-for-media-stream`); sample sizes N=20 paired joins, N=10
cold landings, N=50 token requests (repeat-visit N=5 in S6/S7); first-frame
metrics polled at 25 ms granularity (S6). **Absolute numbers are NOT
WAN-representative** — no WAN RTT/jitter/loss, no real camera encode, no
TURN relay, fast local CPU. Use only for same-rig relative deltas.

### 6a. Baseline before any optimization (PR #6, S6)

PR #6 added the harness only (`test/perf.mjs`, `npm run perf`, own
alt-port stack 3002/7883–7885); `server.js`/`public/` were unmodified
(S6, PR #6 body).

| Metric (median unless noted) | Baseline (PR #6 body) | Reviewer rerun (S6) |
|---|---|---|
| Cold DOMContentLoaded | **102.55 ms** (S6, PR #6 body) | 97.6 ms (S6, reviewer rerun) |
| Cold load event | **104.45 ms** (S6, PR #6 body) | 99.2 ms (S6, reviewer rerun) |
| Cold vendor transferSize | **1,566,509 B** (all 10 runs; decoded 1,566,209 B) (S6, PR #6 body) | 1,566,509 B, all 10 runs (S6, reviewer rerun) |
| Cold landing total (document + app.js + styles.css + vendor) | 11,674 + 57,010 + 14,694 + 1,566,509 = **1,649,887 B (~1.65 MB)** (S6, PR #6 body components; reviewer notes vendor is ~95% of the 1,649,887 B landing bytes) | — |
| Repeat-visit vendor transferSize | **1,566,509 B on every reload** — full re-download; the static server sent no `Cache-Control`/`ETag` (S6, PR #6 body) | 1,566,509 B, all 5 reloads (S6, reviewer rerun) |
| Repeat-visit DOMContentLoaded / load | 55.4 / 56.3 ms (S6, PR #6 body) | 48.8 ms DCL (S6, reviewer rerun) |
| Token latency (N=50, `POST /token`) | **1.32 ms median** (p95 3.13 ms; 443 B; 50/50 × 200) (S6, PR #6 body) | **1.21 ms median** (S6, reviewer rerun) |
| Alice join → Connected | **218.5 ms** (S6, PR #6 body) | 213.5 ms (S6, reviewer rerun) |
| Bob join → Connected | **215.5 ms** (S6, PR #6 body) | 216 ms (S6, reviewer rerun) |
| Bob join → Alice sees Bob's first frame | **613.5 ms** (S6, PR #6 body) | 601.5 ms (S6, reviewer rerun) |
| Bob join → Bob sees Alice's first frame | **259 ms** (S6, PR #6 body) | 262.5 ms (S6, reviewer rerun) |
| Enable-media → preview | Alice **111.5 ms**, Bob **96.5 ms** (~100 ms) (S6, PR #6 body) | Alice 110.5 ms, Bob 95.5 ms (S6, reviewer rerun) |
| Joins succeeded | 20/20 (S6, PR #6 body) | 20/20 (S6, reviewer rerun) |

Reading of the baseline (S6, PR #6 body): vendor was ~94% of landing
bytes and re-downloaded every visit; Bob reached Connected in ~216 ms
but Alice saw Bob's first frame at ~614 ms — ~400 ms of the
join-to-first-frame time happened *after* Connected — whereas subscribing
to already-published Alice took ~259 ms (~44 ms past Connected). Token
minting (1.32 ms median) and enable→preview (~100 ms) were not
bottlenecks on this rig.

### 6b. PR #7 — static gzip + ETag/304 caching (S7)

`server.js` only (S7, PR #7 body): precomputed gzip for compressible
1 KB–2 MB files when `Accept-Encoding` includes gzip; strong ETag with
bodyless `304` on `If-None-Match`; `/vendor/*` served as
`public, max-age=3600, must-revalidate` (deliberately not `immutable`:
the vendor filename is unversioned) and all other static assets as
`no-cache` (always revalidate) (S7, PR #7 body).

| Metric (median) | Before (S6 baseline) | After (PR #7) |
|---|---|---|
| Cold vendor transferSize | 1,566,509 B (S6, PR #6 body) | **353,821 B, −77.4% (~−77%)** — gzip body 353,521 B + headers; decoded still 1,566,209 B (S7, PR #7 body); reviewer rerun reproduced **353,821 B (all 10)** (S7, reviewer rerun) |
| Cold document / app.js / styles.css transferSize | 11,674 / 57,010 / 14,694 B (S6, PR #6 body) | 3,319 / 14,632 / 4,033 B (gzip) (S7, PR #7 body; reproduced exactly in S7 reviewer rerun) |
| Repeat-visit vendor transferSize | 1,566,509 B every reload (S6, PR #6 body) | **0 B** (median/p95/min/max all 0) within the vendor `max-age` — Chrome serves from cache; the `304` revalidation path after expiry is curl-verified rather than shown by the reload metric (S7, PR #7 body; 0 B also in S7 reviewer rerun) |
| Repeat-visit DCL / load | 55.4 / 56.3 ms (S6, PR #6 body) | **20.9 / 21.7 ms** (~55 → ~21 ms) (S7, PR #7 body) |
| Cold DCL / load | 102.55 / 104.45 ms (S6, PR #6 body) | Reviewer rerun (preferred): **95.45 / 97.5 ms** (S7, reviewer rerun); PR #7 body reported 92.15 / 94.15 ms (~92 ms DCL) (S7, PR #7 body). Cold p95 in S7 is run-1-only (one-time cache-fill gzip compute) and noted as such in S7 |
| Token latency (N=50) | 1.32 ms median (S6, PR #6 body) | Unchanged within noise: reviewer **1.14 ms** median / 2.67 ms p95 (S7, reviewer rerun); PR #7 body reported 1.23 / 2.59 ms (S7, PR #7 body) |
| Join → Connected (Alice / Bob) | 218.5 / 215.5 ms (S6, PR #6 body) | Unchanged within noise: reviewer **217.5 / 220.5 ms** (S7, reviewer rerun); PR #7 body reported 211 / 214.5 ms (S7, PR #7 body) |
| Bob join → Alice-sees-Bob / Bob-sees-Alice | 613.5 / 259 ms (S6, PR #6 body) | Unchanged within noise: reviewer **630.5 / 286.5 ms** (S7, reviewer rerun, "shared-box wiggle"); PR #7 body reported 611.5 / 257 ms (S7, PR #7 body) |
| Enable-media → preview (Alice / Bob) | 111.5 / 96.5 ms (S6, PR #6 body) | 111 / 99.5 ms, unchanged within noise (S7, PR #7 body; not in S7 reviewer table) |
| Joins succeeded / console errors | 20/20; 41 favicon-404 errors (S6, PR #6 body) | 20/20; 41 (S7, PR #7 body and S7 reviewer rerun) |

### 6c. PR #8 — frontend lazy load, parallel join, token reuse (S8)

`public/app.js` only (S8, PR #8 body): the top-level static vendor import
was replaced by a cached-promise dynamic `import()` started (unawaited)
on button `focus`/`pointerdown` intent (landing Create / Join-room,
lobby Enable / mic-only / Join-call) and unconditionally at the start
of `enableMedia()`; no idle/background preload, so a plain landing view
fetches zero vendor bytes (S8, PR #8 body; trigger list and
cached-promise/retry semantics verified in S8 reviewer rerun). Lobby
Join runs the LiveKit load and the token request in parallel
(`Promise.all`) (S8, PR #8 body). The landing Create token is kept
in memory only and reused at lobby Join when room+name+PIN are unchanged
— **3 mints/pair → 2 mints/pair** (S8, PR #8 body; "actual 2/pair per code
trace" in S8 reviewer rerun, which notes the harness counted
conservatively at 3).

| Metric (median) | Before (S6/S7 baseline) | After (PR #8) |
|---|---|---|
| Cold landing vendor requests / bytes | 4 requests incl. vendor; 1,566,509 B raw / 353,821 B gzipped (S6, PR #6 body; S7, PR #7 body) | **0 requests / 0 B** — no vendor resource entry at all, cold or repeat, until intent/Enable (S8, PR #8 body; S8 reviewer rerun: "0 samples (no vendor resource entry), repeat also 0") |
| Cold landing request count | 4 (S6, PR #6 body) | **3** (document, app.js, styles.css) (S8, PR #8 body and S8 reviewer rerun) |
| Cold DCL / load | ~92–103 ms DCL (S7, PR #7 body / S6, PR #6 body) | Reviewer rerun (preferred): **35.2 / 37.45 ms** (S8, reviewer rerun); PR #8 body reported **40.1 / 42.2 ms** (~40/~42 ms) (S8, PR #8 body) |
| Cold landing doc+app+css transfer (gzipped) | 3,319 + 14,632 + 4,033 B at PR #7 (S7, PR #7 body) | 3,319 + 16,279 + 4,033 B = **23,631 B** (S8, PR #8 body; components as reported there) |
| Token mints per paired run | 3 (Alice create token discarded + Alice join + Bob join) (S6, PR #6 body) | **2** via create-token reuse (S8, PR #8 body; S8 reviewer rerun code trace) |
| Token latency (N=50) | 1.32 ms median (S6, PR #6 body) | Unchanged path: reviewer **1.38 ms** (S8, reviewer rerun); PR #8 body reported 1.42 ms (S8, PR #8 body) |
| Alice / Bob join → Connected | ~215–218.5 ms (S6, PR #6 body) | Unchanged within noise: reviewer **209 / 235 ms** (S8, reviewer rerun); PR #8 body reported 216.5 / 248.5 ms (S8, PR #8 body) |
| Bob join → Alice-sees-Bob first frame | 613.5 ms (S6, PR #6 body); 611.5 ms at PR #7 (S7, PR #7 body) | Unchanged within noise: reviewer **658 ms** (S8, reviewer rerun); PR #8 body reported 644.5 ms (S8, PR #8 body) |
| Bob join → Bob-sees-Alice first frame | 259 ms (S6, PR #6 body) | Unchanged within noise: reviewer **287 ms** (S8, reviewer rerun); PR #8 body reported 305 ms (S8, PR #8 body) |
| Enable-media → preview (Alice / Bob) | 111.5 / 96.5 ms (S6, PR #6 body) | 131.5 / 130.5 ms (S8, PR #8 body; not reported in the S8 reviewer rerun table — quoted as worker-only) |

#### Rejected experiments (S8 — measured, not shipped)

| Experiment | Result (S8, PR #8 body) | Decision |
|---|---|---|
| Dynacast A/B (sequential publish held constant, N=20/arm): Bob→Alice-sees-Bob median | `dynacast:true` **621.5 ms** vs `dynacast:false` **648 ms** (Bob-sees-Alice 290 vs 282 ms); `false` is ~4% worse, far from the ≥15% bar (S8, PR #8 body; the 621.5 vs 648 ms pair is also cited in S8 reviewer rerun) | **Rejected — kept `dynacast: true`**; the ~400 ms publisher gap is not explained by the dynacast toggle on this stack (S8, PR #8 body) |
| Parallel publish (`Promise.allSettled` `publishTrack`, N=20/arm): Bob-sees-Alice median | Sequential control 618.5 ms / 266.5 ms (Alice-sees-Bob / Bob-sees-Alice) vs parallel **514.5 / 1336 ms**, the 1336 ms bimodal (~75% of runs ≈1350 ms) (S8, PR #8 body); restoring sequential publish returned Bob-sees-Alice to **290 ms** in isolation (S8, PR #8 body; reviewer summarises as "1336 ms bimodal vs ~290 ms sequential", S8 reviewer rerun) | **Rejected — kept sequential publish**; the ~100 ms Alice-sees-Bob gain does not justify the ~1 s regression the other way (S8, PR #8 body) |

### 6d. Cumulative honest summary (S6–S8)

- **Bytes moved, not wall-clock magic.** Cold first-visit page transfer
  went from **~1.65 MB raw** (1,649,887 B landing total, S6, PR #6 body)
  to **~22–24 KB initial landing** (gzipped document+app+css; PR #8
  components 3,319 + 16,279 + 4,033 = 23,631 B, S8, PR #8 body) **plus
  354 KB vendor (353,821 B gzipped, S7) fetched only when joining**
  (lazy import on intent/Enable, S8). A **repeat visit transfers ~0 B of
  vendor** (S7 `max-age`/304 path, verified 0 B in S7 reviewer rerun;
  S8 also fetches 0 vendor bytes until intent). That is a structural
  landing-byte win: a plain landing view never pays for the vendor bundle.
- **Explicitly: there is NO literal "100× faster" end-to-end claim.**
  Join→Connected medians stayed **~215 ms** across S6–S8 (baseline
  218.5/215.5 ms, S6; PR #8 reviewer 209/235 ms, S8) and publisher
  first-frame stayed **~610–645 ms in the worker reports** (611.5 ms at
  PR #7, S7, PR #7 body; 644.5 ms at PR #8, S8, PR #8 body — reviewer
  reruns 630.5 ms and 658 ms respectively, same story). Landing transfer
  before intent fell from 1,649,887 B to 23,631 B (components above);
  end-to-end join/first-frame medians essentially did not move (within
  run-to-run noise). Do not divide a byte ratio into a speed claim.
- **Remaining gap, unresolved.** The new-publisher propagation gap
  (~400 ms post-Connected: Bob Connected ~215 ms vs Alice-sees-Bob
  613.5 ms at baseline, S6) is still present after S7+S8. Dynacast
  toggling did not explain it (S8 A/B above) and parallel publishing
  made the other direction far worse (S8 above), so neither shipped.
- **Hypotheses / future investigation — not findings.** S6–S8 measure
  none of the following; they are recorded here only as next-step
  suspects for the post-Connected publisher gap: LiveKit
  subscribe/dynacast demand timing beyond the toggle tested in S8,
  keyframe/PLI timing, `adaptiveStream` element-size gating, and
  simulcast layer selection. Treat any of these as unproven until a
  future stage measures them on this rig (and, for any WAN claim, on a
  WAN rig this file does not have).

---

*Stage 4 note: §§1–5 were written from S1–S5 only; §6 was added in
Stage 7 from S6–S8 only. If a number above cannot be found in its cited
source, treat the file as wrong and fix the file — do not "correct" the
number from memory.*
