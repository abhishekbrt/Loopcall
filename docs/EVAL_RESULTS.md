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

*Stage 4 note: this file was written from S1–S5 only. If a number above
cannot be found in its cited source, treat the file as wrong and fix the
file — do not "correct" the number from memory.*
