# LoopCall

Instant browser video calling — create a room, share the `/r/<id>` link, and
the next person joins from their browser. No account, no downloads.

> **LoopCall is a working name for this project. It is not affiliated with
> Zoom** (or any other calling product). Comparisons to Zoom in
> `docs/RESEARCH.md` / `docs/EVAL_RESULTS.md` are UX/feature comparisons
> only, based on published Zoom support documentation cited there.

(media over WebRTC via a self-hosted [LiveKit](https://livekit.io/) SFU;
see `PROTOCOL.md` v0.2 for the normative contract.)

## Features

- **Instant link rooms, no account** — landing page mints a server-generated
  room and a shareable `http://localhost:3000/r/<id>` link; joining needs
  only a display name (and the room PIN, if one was set).
- **Audio/video calls** — camera + microphone published through the LiveKit
  SFU (single self-hosted server binary; see Architecture below).
- **Mute / camera toggles**, lobby self-preview, audio-only join/degrade,
  permission-denied guidance per error type.
- **Screen share** — separate share tile, persistent "You're sharing your
  screen" pill with Stop; no system-audio promise in copy.
- **Chat** — live-only messages over reliable data packets; **no history**
  (late joiners start empty; see Limitations).
- **Reactions** (fixed emoji popover) and **hand raise** (✋ badge on tile).
- **Stats panel** — per-track resolution/fps/bitrate/RTT-jitter polled
  ~1 s from `getRTCStatsReport()`; first sample shows byte counters,
  labelled as such in-panel.
- **Optional room PIN** — 4–8 digits, set at creation, stored server-side
  only as a salted scrypt hash; wrong/missing PIN gets a generic error.
- **Max 8 participants per room**, enforced at token issuance.
- No analytics, no third-party scripts/fonts, nothing persisted to
  disk/DB/localStorage (rooms live in server memory; see SECURITY.md).
- **Fast landing** — static files served gzip + strong-ETag/304 (vendor
  `max-age=3600, must-revalidate`, other assets `no-cache`), and the
  LiveKit client is lazily imported only on intent (Create/Join focus,
  Enable camera/mic) or when joining — a plain landing view transfers
  zero vendor bytes. See Performance below and `docs/EVAL_RESULTS.md` §6.

## Quick start (local demo)

Prerequisites: **Node 22**
(`package.json` has no bundler — plain Node HTTP server + static files),
`bash`, `curl` or `wget`, and a Chromium-based browser for real media
(camera/mic require a secure context: HTTPS or `http://localhost`).

```bash
npm install
./scripts/setup-livekit.sh   # pinned livekit-server 1.14.0 into tools/ (gitignored, SHA256-verified)
```

`npm install` also generates `public/vendor/livekit-client.esm.mjs` (the
LiveKit browser bundle, copied from `node_modules/livekit-client` by the
`prepare` script / `npm run build:vendor`). That directory is gitignored:
do not edit or commit the generated file.

Terminal 1 — LiveKit SFU (dev mode; placeholder `devkey`/`secret` are
loopback-only, see Architecture/SECURITY):

```bash
./tools/livekit-server --dev
# listens on 7880/tcp (signaling), 7881/tcp, 7882/udp
```

Terminal 2 — LoopCall app server:

```bash
npm start                    # PORT env, default 3000
# On a shared dev box where 3000 is already taken, use:
PORT=3001 npm start
```

Then:

1. Open **http://localhost:3001** (or `:3000` if you used the default).
2. On the landing page, enter a display name (optional PIN) → **Create room**.
   You land in the lobby at `/r/<id>`; use **Copy invite link** to share it.
3. In a **second browser or a second browser profile** (or a private window),
   open the `/r/<id>` link, enter a name, enable camera/mic if you like,
   and press **Join call**.
4. Both sides should see/hear each other. Allow camera/microphone when the
   browser prompts (that prompt is separate from in-app clicks).

Config is via env only (see `.env.example` for names): `PORT`,
`LIVEKIT_URL` (default `ws://localhost:7880`), `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET`. With no key/secret set, the server falls back to the
dev placeholder credentials **only for loopback LiveKit URLs** and refuses
to start otherwise (fail-closed — see `docs/SECURITY.md`).

### Controls

Landing / lobby:

| Button / field | What it does |
|---|---|
| Create room | Mints a new 12-character room (optional PIN) and opens its lobby |
| Go to lobby | Opens the lobby for a pasted room code / link |
| Enable camera & mic | Local self-preview only — nothing is published yet |
| Try microphone only | Shown after a camera block; preview/join mic-only |
| Join without camera (audio only) | Checkbox: join publishing audio only |
| Join call | Requests a token and publishes your preview tracks to the room |
| Copy invite link | Copies the `/r/<id>` URL |

In-call toolbar (`public/index.html` labels):

| Button | Toggles to |
|---|---|
| Mute mic | Unmute mic |
| Camera off | Camera on |
| Share screen | Stop sharing (plus the "You're sharing" pill's Stop sharing) |
| Chat | Opens/closes the chat panel (unread badge while closed) |
| React | Emoji popover: 👍 ❤️ 😂 🎉 👏 🔥 |
| Raise hand | Lower hand |
| Stats | Opens/closes the call-stats panel |
| Leave | Disconnects, stops tracks, returns to landing |

`Esc` closes the reaction popover, then stats, then chat (the only
keyboard shortcut currently implemented).

### Tests

```bash
npm test
```

`npm test` runs `test/integration.mjs`: it boots **its own** LiveKit
(pinned binary) and app server on **port 3001** (exact-PID cleanup,
refuses occupied ports, leaves any app already on `:3000` untouched —
`:3000` is only probed), then drives two fake-media Chromium contexts
through create → lobby → join and asserts two-way remote video, mute
reflection, and leave propagation. Passing `tools/livekit-server` setup
as above is required first; see `docs/EVAL_RESULTS.md` for recorded
results and the harness's own disclosed limitations (e.g. decoded-frame
counters used instead of directly readable `bytesReceived`).

### Performance

```bash
npm run perf
```

`npm run perf` (`test/perf.mjs`, Stage 7) boots its own alt-port stack
(app `:3002`, LiveKit `7883–7885` — never the demo ports) and measures,
on loopback with headless Chrome + fake media: cold landing
(DOMContentLoaded/load, per-resource transfer sizes), token latency,
paired join→Connected→first-frame timings, repeat-visit transfers, and
steady-state stats. It prints a human table plus a machine-readable
summary (raw runs to `/tmp/loopcall-perf-results.json`, not committed) —
see the harness header for the token-limiter batching it does between
runs. **Rig caveat:** loopback/fake-media numbers are for same-rig
relative deltas only, never WAN claims.

Stage-7 before/after tables (baseline → gzip+ETag caching → lazy
LiveKit load, with reviewer reruns and the rejected dynacast /
parallel-publish experiments) live in
[`docs/EVAL_RESULTS.md` §6](docs/EVAL_RESULTS.md#6-stage-7--performance):
the win is landing bytes (zero vendor bytes before intent; ~0 B vendor
on repeat within cache), while join/first-frame medians were
essentially unchanged — there is no "100× faster" end-to-end claim.

## Production deployment

Deployment-ready Docker + HTTPS configs live in `deploy/` (`Dockerfile`,
Compose stack, LiveKit + Layer-4 Caddy configs) with the full runbook in
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md): a single Linux VM with a public
IP serving the app over HTTPS, LiveKit signaling over `wss://`, and media
via LiveKit's embedded TURN (TLS terminated by Caddy on :443). **Not yet
deployed anywhere public** — a live deployment still needs your own VM +
domain (three DNS records, firewall ports, real secrets in a VM-local
`deploy/.env.production`); the local quick start above remains the
supported demo path until that checklist is run. From the repo root:

```bash
cp deploy/.env.production.example deploy/.env.production   # edit DOMAIN + fresh secrets; chmod 600 it
# render deploy/livekit.generated.yaml + deploy/caddy.generated.yaml (docs/DEPLOYMENT.md §4), then:
deploy/check-env.sh   # must print OK (no placeholders in .env.production or rendered configs)
docker compose -f deploy/docker-compose.yml --env-file deploy/.env.production up -d --build
```

## Architecture (summary)

Full contract: [`PROTOCOL.md`](PROTOCOL.md) (v0.2, LiveKit SFU).
Decision record: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

- **Our Node server (`server.js`) only:** serves static files from
  `public/`, mints 12-character room ids, stores optional PIN hashes,
  rate-limits token issuance, enforces the 8-participant cap, and issues
  short-lived LiveKit access tokens (`POST /token`). It never relays media.
- **Media/presence/chat go through LiveKit**, a self-hosted WebRTC SFU
  (single Go binary). Rationale, in short: one flat publisher uplink +
  simulcast/adaptive-stream instead of O(n²) mesh connections, a proven
  client SDK, and a spike gate that passed (see EVAL_RESULTS.md §1) —
  mesh was the fallback and is superseded.
- **Honest encryption note:** WebRTC media is DTLS-SRTP encrypted on each
  participant↔SFU hop, but **the SFU terminates DTLS-SRTP per hop**, so
  the self-hosted SFU operator can access media in memory. There is no
  end-to-end encryption in this version; chat rides the same
  server-visible data channel. Never claim otherwise. Details and gaps:
  [`docs/SECURITY.md`](docs/SECURITY.md).

## Project layout

```
server.js                 # Node HTTP server: static hosting, /token, room/PIN registry (in-memory)
public/                   # browser client (SPA): index.html, app.js, styles.css (vendor/ is generated on install, gitignored)
scripts/                  # setup-livekit.sh (pinned SFU into tools/) + prepare-vendor.mjs (generates public/vendor/)
test/integration.mjs      # Stage-2 two-browser integration gate (npm test)
PROTOCOL.md               # normative client/server contract (v0.2)
docs/ARCHITECTURE.md      # mesh-vs-SFU decision gate + spike evidence
docs/RESEARCH.md          # Stage-1 research synthesis (UX/security/metrics definitions)
docs/TEAM.md              # agent team roles + PR rules
docs/EVAL_RESULTS.md      # measured results, sources, claims-vs-Zoom table
docs/SECURITY.md          # threat model, implemented protections, pre-deployment checklist
.env.example              # env var names (copy values locally; never commit secrets)
tools/                    # livekit-server binary (gitignored; fetched by the setup script)
```

## Team / PR workflow

Built by an agent team through a strict PR loop — no direct pushes to
`main`: workers commit small logical commits (`feat:`/`fix:`/`docs:`/
`test:`) on isolated branches/worktrees and open PRs; an independent
read-only reviewer approves or requests an exact fix list; only the
orchestrator merges (squash) on approval. Full rules, roles, stage
gates, and the priority cut list: [`docs/TEAM.md`](docs/TEAM.md).

## Status & limitations

Localhost demo quality, not a public deployment. Known limits:

- **No chat history/replay** — messages are live-only; late joiners and
  reconnected clients miss what was sent while away (by protocol design).
- **No recording, captions, PSTN, virtual backgrounds, breakout rooms,
  waiting room, or accounts** — dropped for the build timebox
  (see `docs/TEAM.md` cut list; captions are noted accessibility debt,
  mitigated only partially by chat + aria-live).
- **Display names are self-asserted** — anyone with the link (and PIN)
  can join and pick any name; there are no host controls.
- **Internet use needs more than this repo**: HTTPS/`wss://` (browsers
  only offer camera/mic in secure contexts), a TURN server (coturn) for
  NAT traversal, and non-placeholder LiveKit keys. Until then, joining
  from another device/network is not supported by the quick start —
  see the checklist in [`docs/SECURITY.md`](docs/SECURITY.md).
- **Rooms die with the server process** — the room/PIN registry is
  in-memory (2 h room/token TTL in code); a restart invalidates links.
- Chromium/fake-media evals only — Safari needs a manual pass before
  claiming support (see `docs/SECURITY.md`).

All measured numbers behind this status live in
[`docs/EVAL_RESULTS.md`](docs/EVAL_RESULTS.md), each cited to its source
(PR comment / architecture record) with rig caveats. No WAN-superiority
claim over Zoom is made from localhost tests.

## License

**TBD — no license file exists in this repo yet.** Treat all code as
unlicensed / all rights reserved until a `LICENSE` file is added.
