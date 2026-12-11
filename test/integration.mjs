// LoopCall Stage-2 + Stage-3 integration gate: two real browser clients.
//
//   Alice creates a room from the landing page, enables camera/mic in the
//   lobby and joins. Bob opens the invite URL, does the same. Each side
//   must see the other's video, Alice's mute must show on Bob's tile, and
//   Alice leaving must remove her tile on Bob's side (and return Alice to
//   the landing view).
//
//   Stage-3 checks run after the Stage-2 remote-video checks and BEFORE
//   mute/leave (leave is last -- it changes call state): avatar hidden while
//   remote video renders, chat (incl. XSS-literal payload + unread badge),
//   reaction float, hand raise/lower, screen share, and stats panel.
//   Screen capture itself is STUBBED (see the share check): headless Chrome
//   cannot drive the real getDisplayMedia picker, so Alice's context gets an
//   addInitScript that returns canvas.captureStream(10). The Share UI,
//   publish path, remote tile and stop path are all real app/LiveKit code.
//
//   Stage-8 effects checks run in two segments because the flow forces it:
//   lobby checks (solid keying + raw-source sample, grayscale, mid-band
//   feather) run after Alice's lobby Enable and BEFORE her Join, so she
//   joins with the solid background still on; the remote/mid-call checks
//   (join-with-effect on Bob's tile, sepia toggle, toggle-off-restores-raw)
//   run after the Stage-3 checks and BEFORE the mute/leave finale, so
//   leave remains the last call-state check. Alice's camera is STUBBED
//   (see the camera stub below): getUserMedia video is replaced by a
//   canvas.captureStream(30) known scene while the microphone track still
//   comes from the real (fake-device) audio call. Bob's camera is NOT
//   stubbed (keeps the proven fake-device path). Pixel checks draw the
//   relevant <video> frame to a 2d canvas and poll with bounded waits.
//
// The harness owns both servers it starts (LiveKit dev binary + the app on
// PORT=3001) and kills them by tracked PID only -- never a broad pkill.
// Port 3000 belongs to an unrelated app and is only checked for liveness.
//
// Adaptation notes (selectors read from public/app.js / public/index.html
// in this worktree):
//   - create:  #create-name + #btn-create -> pushState to /r/<12-char>
//   - lobby:   #btn-enable-media ("Enable camera & mic"), preview is
//              #lobby-preview, name is #lobby-name (Bob case; Alice's is
//              pre-filled from landing state)
//   - join:    #btn-join-call ("Join call"); call view #view-call, status
//              #conn-status-text, self PiP #local-preview
//   - remote tiles live in #video-grid .tile, labelled by .tile-name; the
//              mic indicator is .mic-indicator with data-muted true/false
//              and aria-label "Microphone muted"/"Microphone on"
//   - controls: #btn-mic (aria-pressed=true once muted), #btn-leave
//   - effects panel: #fx-filter / #fx-bg / #fx-key / #fx-bgcolor controls
//     and #fx-sample in #effects-panel (lobby slot #effects-lobby-slot;
//     in call the panel moves to #effects-dock, opened via #btn-effects).
//     Raw camera for sampling/processing is the hidden #fx-source video.
//   - the LiveKit Room object is module-scoped in app.js (not on window),
//     so RTCRtpReceiver "bytesReceived" stats are not reachable from the
//     page. The stats check therefore falls back to DOM evidence that
//     bytes really arrived and decoded: getVideoPlaybackQuality()
//     totalVideoFrames advancing + currentTime advancing over a 1s sample,
//     on top of readyState>=2 / videoWidth>0. This limitation is printed
//     by the check itself rather than silently claiming raw byte counts.

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'http://localhost:3001';
const APP_PORT = 3001;
const LIVEKIT_PORTS_TCP = [7880, 7881];
const LIVEKIT_UDP_PORT = 7882;
// Alt-port run support: null in the committed harness = LiveKit --dev on
// the default ports above (7880/7881/7882) with server.js loopback
// defaults. The /tmp copy used while the demo occupies :3001/:7880 remaps
// ONLY the port/config constants in this block (BASE/APP_PORT,
// LIVEKIT_PORTS_TCP, LIVEKIT_UDP_PORT, LIVEKIT_CONFIG_PATH) to
// 3002/7883/7884/7885 + a config-file path; the boot code below then
// mirrors test/perf.mjs (alt config file, LIVEKIT_URL/API env for the
// app). Committed-vs-copy diff is exactly those constant lines, so a
// reviewer can remap-check by substituting them back.
const LIVEKIT_CONFIG_PATH = null;
const CHROME = '/opt/devbox-tools/remote-browser/current/chrome-linux64/chrome';
const SPIKE_LIVEKIT = '/tmp/loopcall-spike/tools/livekit-server';
const SHOTS_DIR = '/tmp/loopcall-s3qa-shots';
const WATCHDOG_MS = 180_000;

const results = [];
const dialogs = [];
const consoleErrors = { alice: [], bob: [], app: [], livekit: [] };
const serverLogTail = { app: [], livekit: [] }; // buffered, dumped only on failure (LiveKit --dev is extremely chatty)
const children = {}; // label -> ChildProcess (tracked PID only)
let browser = null;
let cleanedUp = false;

function check(name, pass, detail = '') {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` -- ${detail}` : ''}`);
  return !!pass;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tcpOpen(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { sock.destroy(); } catch { /* noop */ } resolve(v); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function udpBindable(port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', () => resolve(false));
    sock.bind(port, '127.0.0.1', () => { sock.close(() => resolve(true)); });
  });
}

async function waitFor(label, fn, timeoutMs, intervalMs = 200) {
  const start = performance.now();
  let last;
  while (performance.now() - start < timeoutMs) {
    try { last = await fn(); if (last) return { ok: true, value: last, ms: Math.round(performance.now() - start) }; }
    catch { /* keep polling */ }
    await sleep(intervalMs);
  }
  return { ok: false, value: last, ms: Math.round(performance.now() - start) };
}

function spawnTracked(label, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  children[label] = child;
  const keep = (chunk) => {
    // Buffer instead of echoing: livekit-server --dev logs full SDPs at
    // DEBUG level, which would bury the PASS/FAIL lines. The tail is
    // printed in the summary only when a check failed.
    const lines = chunk.toString().split('\n').filter(Boolean).map((l) => l.slice(0, 400));
    serverLogTail[label] = (serverLogTail[label] || []).concat(lines).slice(-80);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('error', (err) => console.log(`[${label}] spawn error: ${err.message}`));
  return child;
}

async function killTracked(label) {
  const child = children[label];
  if (!child || child.exitCode !== null || child.signalCode) return;
  const pid = child.pid;
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  const exited = await waitFor(`${label}-exit`, () => child.exitCode !== null || child.signalCode !== null, 5000, 100);
  if (!exited.ok) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await waitFor(`${label}-kill-exit`, () => child.exitCode !== null || child.signalCode !== null, 3000, 100);
  }
}

async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  try { if (browser) await browser.close(); } catch { /* noop */ }
  browser = null;
  await killTracked('app');
  await killTracked('livekit');
}

// Watchdog: if anything hangs, tear down only our tracked processes.
const watchdog = setTimeout(async () => {
  console.log(`FAIL watchdog -- exceeded ${WATCHDOG_MS / 1000}s, tearing down tracked processes`);
  results.push({ name: 'watchdog-180s', pass: false, detail: 'overall harness timeout' });
  await cleanup();
  printSummaryAndExit(2);
}, WATCHDOG_MS);

function printSummaryAndExit(code) {
  clearTimeout(watchdog);
  console.log('\n--- page console errors / pageerrors ---');
  const all = [
    ...consoleErrors.alice.map((l) => `ALICE ${l}`),
    ...consoleErrors.bob.map((l) => `BOB ${l}`),
  ];
  if (all.length === 0) console.log('(none captured)');
  else all.forEach((l) => console.log(l));
  const anyFailed = results.some((r) => !r.pass);
  if (anyFailed) {
    for (const lbl of ['livekit', 'app']) {
      const tail = serverLogTail[lbl] || [];
      if (tail.length) {
        console.log(`--- ${lbl} server log tail (last ${Math.min(tail.length, 25)} lines) ---`);
        tail.slice(-25).forEach((l) => console.log(`[${lbl}] ${l}`));
      }
    }
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== SUMMARY: ${results.length - failed.length}/${results.length} checks passed ===`);
  if (failed.length) failed.forEach((r) => console.log(`FAILED: ${r.name} -- ${r.detail}`));
  console.log(failed.length || code !== 0 ? 'OVERALL: FAIL' : 'OVERALL: PASS');
  process.exit(code !== 0 ? code : (failed.length ? 1 : 0));
}

function attachPageLogging(page, who) {
  page.on('dialog', async (dialog) => {
    dialogs.push(`${who}: ${dialog.type()} ${dialog.message()}`);
    try { await dialog.dismiss(); } catch { /* noop */ }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors[who].push(`console.error: ${msg.text()}`);
  });
  page.on('pageerror', (err) => consoleErrors[who].push(`pageerror: ${err.message}`));
  page.on('requestfailed', (req) => {
    consoleErrors[who].push(`requestfailed: ${req.method()} ${req.url()} ${req.failure()?.errorText || ''}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) consoleErrors[who].push(`http ${res.status()}: ${res.url()}`);
  });
}

async function httpStatus(url) {
  try { return (await fetch(url)).status; } catch { return null; }
}

// --- in-page probes -------------------------------------------------------

const REMOTE_PROBE = (remoteName) => {
  const tiles = [...document.querySelectorAll('#video-grid .tile')];
  const tile = tiles.find((t) => (t.querySelector('.tile-name')?.textContent || '').includes(remoteName));
  if (!tile) return { present: false, tileCount: tiles.length };
  const video = tile.querySelector('video');
  const mic = tile.querySelector('.mic-indicator');
  const avatar = tile.querySelector('.tile-avatar');
  const hand = tile.querySelector('.hand-badge');
  let frames = null;
  try { frames = video?.getVideoPlaybackQuality?.().totalVideoFrames ?? null; } catch { frames = null; }
  return {
    present: true,
    readyState: video?.readyState ?? -1,
    videoWidth: video?.videoWidth ?? 0,
    videoHeight: video?.videoHeight ?? 0,
    currentTime: video?.currentTime ?? 0,
    paused: video?.paused ?? null,
    frames,
    trackReady: video?.srcObject?.getVideoTracks?.()[0]?.readyState ?? null,
    micMuted: mic?.dataset?.muted ?? null,
    micLabel: mic?.getAttribute('aria-label') ?? null,
    avatarHidden: avatar ? avatar.hidden : null,
    avatarDisplay: avatar ? getComputedStyle(avatar).display : null,
    handBadgeHidden: hand ? hand.hidden : null,
    handBadgeDisplay: hand ? getComputedStyle(hand).display : null,
    handBadgeText: hand?.textContent ?? null,
    reactionFloats: [...tile.querySelectorAll('.reaction-float')].map((e) => e.textContent),
  };
};

const SELF_PROBE = () => {
  const v = document.querySelector('#local-preview');
  const preview = document.querySelector('#lobby-preview');
  const pick = (el) => el && {
    readyState: el.readyState, videoWidth: el.videoWidth, videoHeight: el.videoHeight,
    liveTracks: el.srcObject?.getTracks?.().filter((t) => t.readyState === 'live').length ?? 0,
    hasVideoTrack: !!el.srcObject?.getVideoTracks?.().length,
  };
  return {
    callVisible: !!document.querySelector('#view-call') && !document.querySelector('#view-call').hidden,
    landingVisible: !!document.querySelector('#view-landing') && !document.querySelector('#view-landing').hidden,
    conn: document.querySelector('#conn-status-text')?.textContent ?? null,
    self: pick(v),
    preview: pick(preview),
    micPressed: document.querySelector('#btn-mic')?.getAttribute('aria-pressed') ?? null,
  };
};

const CHAT_PROBE = () => {
  const panel = document.querySelector('#chat-panel');
  const unread = document.querySelector('#chat-unread');
  return {
    panelHidden: panel?.hidden ?? null,
    panelVisible: !!(panel && !panel.hidden),
    unreadHidden: unread?.hidden ?? null,
    unreadText: unread?.textContent ?? null,
    unreadCount: parseInt(unread?.textContent || '0', 10) || 0,
    scriptElementsInChat: document.querySelectorAll('#chat-messages script').length,
    messages: [...document.querySelectorAll('#chat-messages .chat-msg')].map((m) => ({
      sender: m.querySelector('.chat-sender')?.textContent ?? null,
      text: m.querySelector('.chat-text')?.textContent ?? null,
      own: m.classList.contains('own'),
    })),
  };
};

const SHARE_PROBE = (remoteName) => {
  const tiles = [...document.querySelectorAll('#video-grid .tile.share-tile')];
  const tile = tiles.find((t) => (t.querySelector('.tile-name')?.textContent || '').includes(remoteName)) || tiles[0] || null;
  const v = tile?.querySelector('video');
  return {
    count: tiles.length,
    present: !!tile,
    name: tile?.querySelector('.tile-name')?.textContent ?? null,
    readyState: v?.readyState ?? -1,
    videoWidth: v?.videoWidth ?? 0,
    videoHeight: v?.videoHeight ?? 0,
    hasSrcObject: !!v?.srcObject,
    liveVideoTracks: v?.srcObject?.getVideoTracks?.().filter((t) => t.readyState === 'live').length ?? 0,
    tileClass: tile?.className ?? null,
  };
};

const SHARE_PILL_PROBE = () => {
  const pill = document.querySelector('#share-pill');
  const btn = document.querySelector('#btn-share');
  return {
    pillHidden: pill?.hidden ?? null,
    pillVisible: !!(pill && !pill.hidden),
    btnText: btn?.querySelector('.control-text')?.textContent ?? null,
    btnPressed: btn?.getAttribute('aria-pressed') ?? null,
  };
};

// ---- Stage-8 pixel probe ------------------------------------------------
// Alice's stubbed camera scene (640x480): solid green (0,255,0) background,
// orange (255,119,0) filled circle centred (320,240) r=60, mid-band patch
// rgb(0,180,60) rect x440..560 y180..300 (centre (500,240)), plus a small
// moving box along y=400 (keeps captureStream(30) producing frames; clear
// of every sampled point and of the sampler's 16px corner patches).
// Relative sample points: corner (0.05,0.05), centre (0.5,0.5),
// patch (500/640, 240/480) = FX_PATCH_REL.
const FX_PATCH_REL = [0.78125, 0.5];

const PIXEL_PROBE = (spec) => {
  // spec: { id: 'lobby-preview', points } | { tile: 'Alice', points }
  let video = null;
  if (spec.id) {
    video = document.querySelector('#' + spec.id);
  } else if (spec.tile) {
    const tiles = [...document.querySelectorAll('#video-grid .tile')];
    const tile = tiles.find((t) => (t.querySelector('.tile-name')?.textContent || '').includes(spec.tile));
    video = tile?.querySelector('video') || null;
  }
  if (!video || !video.videoWidth || !video.videoHeight) {
    return {
      present: !!video,
      readyState: video?.readyState ?? -1,
      videoWidth: video?.videoWidth ?? 0,
      videoHeight: video?.videoHeight ?? 0,
      pixels: null,
    };
  }
  const w = video.videoWidth;
  const h = video.videoHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  // Draws the decoded frame itself: CSS mirroring/tile layout do not apply.
  ctx.drawImage(video, 0, 0, w, h);
  const pixels = spec.points.map(([rx, ry]) => {
    const x = Math.max(0, Math.min(w - 1, Math.floor(rx * w)));
    const y = Math.max(0, Math.min(h - 1, Math.floor(ry * h)));
    const d = ctx.getImageData(x, y, 1, 1).data;
    return [d[0], d[1], d[2]];
  });
  return { present: true, readyState: video.readyState, videoWidth: w, videoHeight: h, pixels };
};

const fxWithin = (px, target, tol) => !!px && px.every((v, i) => Math.abs(v - target[i]) <= tol);
const fxRgbStr = (px) => (px ? `(${px[0]},${px[1]},${px[2]})` : '(none)');
const fxHexToRgb = (hex) => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

async function samplePixels(page, spec) {
  try { return await page.evaluate(PIXEL_PROBE, spec); } catch { return null; }
}

async function pollPixels(page, spec, predicate, timeoutMs, intervalMs = 200) {
  return waitFor('fx-pixels', async () => {
    const s = await samplePixels(page, spec);
    return s?.pixels && predicate(s) ? s : null;
  }, timeoutMs, intervalMs);
}

async function setFxSelect(page, selector, value) {
  await page.evaluate(([sel, val]) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('missing ' + sel);
    el.value = val;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, [selector, value]);
}

// LiveKit Room is module-scoped in app.js; probe anything reachable and be
// honest about what is not.
async function probeStatsReachability(page) {
  return page.evaluate(() => {
    const reached = ['room', '__room', 'livekitRoom', 'state', '__LOOPCALL_ROOM__']
      .filter((k) => k in window);
    const video = document.querySelector('#video-grid .tile video');
    const track = video?.srcObject?.getVideoTracks?.()[0] || null;
    return {
      globals: reached,
      trackGetStats: track && typeof track.getStats === 'function' ? typeof track.getStats : null,
    };
  }).catch(() => ({ globals: [], trackGetStats: null }));
}

// --- main -----------------------------------------------------------------

let alicePage = null;
let bobPage = null;
let aliceJoinAt = null;
let bobJoinAt = null;

try {
  mkdirSync(SHOTS_DIR, { recursive: true });

  // Ports must be free before we start anything of our own (never adopt or
  // kill a foreign process).
  const preBusy = [];
  for (const p of [...LIVEKIT_PORTS_TCP, APP_PORT]) if (await tcpOpen(p)) preBusy.push(`tcp:${p}`);
  if (!(await udpBindable(LIVEKIT_UDP_PORT))) preBusy.push(`udp:${LIVEKIT_UDP_PORT}`);
  if (!check('ports-free-before-start', preBusy.length === 0,
    preBusy.length ? `already busy: ${preBusy.join(', ')} (refusing to touch foreign processes)` : `${LIVEKIT_PORTS_TCP[0]}/${LIVEKIT_PORTS_TCP[1]}/${LIVEKIT_UDP_PORT}/${APP_PORT} free`)) {
    throw new Error('precondition: port busy');
  }

  // LiveKit dev binary.
  let livekitBin = SPIKE_LIVEKIT;
  if (!existsSync(livekitBin)) {
    console.log('spike binary not found, running scripts/setup-livekit.sh ...');
    execFileSync('bash', [path.join(ROOT, 'scripts/setup-livekit.sh')], { cwd: ROOT, stdio: 'inherit' });
    livekitBin = path.join(ROOT, 'tools/livekit-server');
  }
  // Committed default: LiveKit --dev on 7880/7881/7882. When
  // LIVEKIT_CONFIG_PATH is remapped (alt-port /tmp copy only), mirror
  // test/perf.mjs: write a config copy on the alt ports, spawn with it.
  let livekitArgs = ['--dev'];
  if (LIVEKIT_CONFIG_PATH) {
    writeFileSync(LIVEKIT_CONFIG_PATH, [
      `port: ${LIVEKIT_PORTS_TCP[0]}`,
      'log_level: info',
      'rtc:',
      `  tcp_port: ${LIVEKIT_PORTS_TCP[1]}`,
      `  udp_port: ${LIVEKIT_UDP_PORT}`,
      '  use_external_ip: false',
      'keys:',
      '  devkey: secret',
      '',
    ].join('\n'));
    livekitArgs = ['--config', LIVEKIT_CONFIG_PATH, '--node-ip', '127.0.0.1'];
  }
  const livekit = spawnTracked('livekit', livekitBin, livekitArgs, { cwd: ROOT });
  console.log(`livekit pid=${livekit.pid} bin=${livekitBin} args=${livekitArgs.join(' ')}`);
  const lkUp = await waitFor(`livekit-${LIVEKIT_PORTS_TCP[0]}`, () => tcpOpen(LIVEKIT_PORTS_TCP[0], 300), 15_000, 250);
  if (!check('livekit-start', lkUp.ok, `pid=${livekit.pid} port${LIVEKIT_PORTS_TCP[0]} open=${lkUp.ok} in ${lkUp.ms}ms`)) {
    throw new Error(`livekit did not open ${LIVEKIT_PORTS_TCP[0]}`);
  }

  // App server on 3001.
  const app = spawnTracked('app', process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      // Alt-port copy only (mirrors test/perf.mjs): point the app at the
      // alt LiveKit signaling port. Committed default keeps server.js
      // loopback defaults (ws://localhost:7880, devkey/secret fallback).
      ...(LIVEKIT_CONFIG_PATH ? {
        LIVEKIT_URL: `ws://localhost:${LIVEKIT_PORTS_TCP[0]}`,
        LIVEKIT_API_KEY: 'devkey',
        LIVEKIT_API_SECRET: 'secret',
      } : {}),
    },
  });
  console.log(`app pid=${app.pid} PORT=${APP_PORT}`);
  const health = await waitFor('app-health', async () => (await httpStatus(`${BASE}/health`)) === 200, 15_000, 250);
  if (!check('app-server-health', health.ok, `GET /health 200=${health.ok} in ${health.ms}ms pid=${app.pid}`)) {
    throw new Error('app /health did not return 200');
  }

  // Browser: system Chrome via playwright-core, fake media devices.
  browser = await chromium.launch({
    executablePath: CHROME,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });
  const newClient = async (who) => {
    const ctx = await browser.newContext();
    await ctx.grantPermissions(['camera', 'microphone'], { origin: BASE });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15_000);
    attachPageLogging(page, who);
    return { ctx, page };
  };

  // ---- Alice: landing -> create room -> lobby -> enable -> join ----
  const alice = await newClient('alice');
  alicePage = alice.page;
  // Screen capture STUBBED for Alice only: headless Chrome cannot drive the
  // real getDisplayMedia picker. The stub returns canvas.captureStream(10);
  // the Share-button UI, LiveKit publish, Bob's share tile and the stop path
  // are the real app code. Installed before Alice's first navigation.
  await alice.ctx.addInitScript(() => {
    window.__loopcall_s3_screen_stub = true;
    const stub = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const g = canvas.getContext('2d');
      let frame = 0;
      const paint = () => {
        frame += 1;
        g.fillStyle = frame % 2 ? '#2255cc' : '#228855';
        g.fillRect(0, 0, 640, 480);
        g.fillStyle = '#ffffff';
        g.font = '28px sans-serif';
        g.fillText('STUB SCREEN ' + frame, 24, 48);
      };
      paint();
      const timer = setInterval(paint, 100);
      const stream = canvas.captureStream(10);
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', () => clearInterval(timer), { once: true });
        try { track.contentHint = 'detail'; } catch { /* unsupported */ }
      }
      return stream;
    };
    try { navigator.mediaDevices.getDisplayMedia = stub; }
    catch { Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { configurable: true, writable: true, value: stub }); }
  });
  // Stage-8 camera STUB for Alice only (Bob keeps the fake-device camera):
  // getUserMedia video requests are answered with canvas.captureStream(30)
  // painting the known scene described at PIXEL_PROBE (green background,
  // orange centre circle, rgb(0,180,60) mid-band patch, moving box clear
  // of all sample points); the microphone track still comes from the real
  // (fake-device) getUserMedia audio call, so the mute check stays real.
  // Separate from the getDisplayMedia screen stub above (untouched) and
  // installed before Alice's first navigation, hence before her lobby
  // Enable click. video:false requests pass through to the original.
  await alice.ctx.addInitScript(() => {
    window.__loopcall_stage8_camera_stub = true;
    const mediaDevices = navigator.mediaDevices;
    const originalGetUserMedia = mediaDevices.getUserMedia?.bind(mediaDevices);
    if (!originalGetUserMedia) return;
    const stubGetUserMedia = async (constraints) => {
      const wantsVideo = !!(constraints && constraints.video);
      const wantsAudio = !!(constraints && constraints.audio);
      if (!wantsVideo) return originalGetUserMedia(constraints);
      let audioTracks = [];
      if (wantsAudio) {
        try {
          const audioStream = await originalGetUserMedia({ video: false, audio: constraints.audio });
          audioTracks = audioStream.getAudioTracks();
        } catch { audioTracks = []; /* scene still returned; a dead mic would surface in the real mute check */ }
      }
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const g = canvas.getContext('2d');
      let frame = 0;
      const paint = () => {
        frame += 1;
        g.fillStyle = 'rgb(0,255,0)';
        g.fillRect(0, 0, 640, 480);
        g.fillStyle = 'rgb(0,180,60)';
        g.fillRect(440, 180, 120, 120);
        g.fillStyle = 'rgb(255,119,0)';
        g.beginPath();
        g.arc(320, 240, 60, 0, Math.PI * 2);
        g.fill();
        const bx = 40 + ((frame * 4) % 480);
        g.fillStyle = 'rgb(255,255,255)';
        g.fillRect(bx, 400, 16, 12);
      };
      paint();
      const stream = canvas.captureStream(30);
      const timer = setInterval(paint, 33);
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        try { videoTrack.contentHint = 'detail'; } catch { /* unsupported */ }
        videoTrack.addEventListener('ended', () => clearInterval(timer), { once: true });
      }
      return new MediaStream([...audioTracks, ...stream.getVideoTracks()]);
    };
    try { mediaDevices.getUserMedia = stubGetUserMedia; }
    catch { Object.defineProperty(mediaDevices, 'getUserMedia', { configurable: true, writable: true, value: stubGetUserMedia }); }
  });

  await alicePage.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
  await alicePage.locator('#view-landing').waitFor({ state: 'visible' });
  await alicePage.fill('#create-name', 'Alice');
  await alicePage.click('#btn-create');

  const roomWait = await waitFor('alice-room-url', async () => {
    const m = /^\/r\/([a-z0-9]{12})$/.exec(new URL(alicePage.url()).pathname);
    const lobbyVisible = await alicePage.locator('#view-lobby').isVisible().catch(() => false);
    return m && lobbyVisible ? m[1] : null;
  }, 10_000, 200);
  const roomId = roomWait.value;
  if (!check('alice-create-room-url', roomWait.ok && !!roomId,
    roomId ? `/r/${roomId} lobby visible in ${roomWait.ms}ms` : `url=${alicePage.url()}`)) {
    throw new Error('alice create room failed');
  }

  await alicePage.click('#btn-enable-media');
  const alicePreview = await waitFor('alice-preview', async () => {
    const s = await alicePage.evaluate(SELF_PROBE);
    return s.preview && s.preview.videoWidth > 0 && s.preview.readyState >= 2 && s.preview.liveTracks > 0 ? s : null;
  }, 10_000, 200);
  if (!check('alice-lobby-enable-media', alicePreview.ok,
    alicePreview.ok ? `preview ${alicePreview.value.preview.videoWidth}x${alicePreview.value.preview.videoHeight} readyState=${alicePreview.value.preview.readyState}` : 'lobby preview never became live')) {
    throw new Error('alice enable media failed');
  }

  // ---- Stage-8 fx (lobby): solid keying + raw-source sample, grayscale,
  // mid-band feather. Alice joins right after this segment with the solid
  // background still on (fx-join-with-effect-remote proves it on Bob).
  {
    let fxSolidDone = false;
    let fxGrayDone = false;
    let fxMidDone = false;
    try {
      // (1) Solid keying on the lobby preview, then Sample-my-background
      // with the effect already ON (stronger order): the sampler reads the
      // RAW hidden #fx-source corners, so #fx-key must return to green even
      // though the displayed preview corner is already solid blue. A
      // sentinel key value (set without dispatching 'input', so live
      // keying is undisturbed) stops the default #00ff00 passing unsampled.
      await setFxSelect(alicePage, '#fx-bg', 'solid');
      const solidSpec = { id: 'lobby-preview', points: [[0.05, 0.05], [0.5, 0.5]] };
      const solidWait = await pollPixels(alicePage, solidSpec,
        (s) => fxWithin(s.pixels[0], [59, 130, 246], 12) && fxWithin(s.pixels[1], [255, 119, 0], 20), 5_000);
      await alicePage.evaluate(() => { const el = document.querySelector('#fx-key'); if (el) el.value = '#123456'; }).catch(() => { /* noop */ });
      await alicePage.click('#fx-sample');
      const keyWait = await waitFor('fx-key-sampled', async () => {
        const v = await alicePage.evaluate(() => document.querySelector('#fx-key')?.value ?? null).catch(() => null);
        const rgb = fxHexToRgb(v);
        return rgb && v !== '#123456' && rgb[1] >= 200 && rgb[0] <= 60 && rgb[2] <= 60 ? { value: v, rgb } : null;
      }, 3_000, 100);
      fxSolidDone = true;
      const solidPx = solidWait.value?.pixels || (await samplePixels(alicePage, solidSpec))?.pixels;
      const finalKeyVal = await alicePage.evaluate(() => document.querySelector('#fx-key')?.value ?? null).catch(() => null);
      const camStub = await alicePage.evaluate(() => window.__loopcall_stage8_camera_stub === true).catch(() => false);
      check('fx-lobby-solid-keying', solidWait.ok && keyWait.ok && camStub === true,
        `camera STUBBED canvas scene (mic real)=${camStub}; corner=${fxRgbStr(solidPx?.[0])} expected (59,130,246)+-12; centre=${fxRgbStr(solidPx?.[1])} expected (255,119,0)+-20 (observed in ${solidWait.ms}ms); #fx-key after Sample-my-background with effect ON=${keyWait.value?.value ?? finalKeyVal ?? '(none)'} rgb=${fxRgbStr(keyWait.value?.rgb)} expected #00ff00-ish (R<=60,G>=200,B<=60) from RAW source corners (sentinel was #123456)`);

      // (2) Grayscale with bg off: centre keeps orange luminance, loses saturation.
      await setFxSelect(alicePage, '#fx-bg', 'none');
      await setFxSelect(alicePage, '#fx-filter', 'grayscale');
      const graySpec = { id: 'lobby-preview', points: [[0.5, 0.5]] };
      const grayWait = await pollPixels(alicePage, graySpec, (s) => {
        const c = s.pixels[0];
        const sat = Math.max(...c) - Math.min(...c);
        const lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
        return sat <= 3 && Math.abs(lum - 139) <= 20;
      }, 5_000);
      fxGrayDone = true;
      const grayPx = grayWait.value?.pixels?.[0] || (await samplePixels(alicePage, graySpec))?.pixels?.[0];
      const graySat = grayPx ? Math.max(...grayPx) - Math.min(...grayPx) : null;
      const grayLum = grayPx ? Math.round(0.2126 * grayPx[0] + 0.7152 * grayPx[1] + 0.0722 * grayPx[2]) : null;
      check('fx-lobby-grayscale', grayWait.ok,
        `bg none then filter grayscale; centre=${fxRgbStr(grayPx)} saturation(max-min)=${graySat} (<=3); Rec709 luminance=${grayLum} expected ~139+-20 for orange (255,119,0); observed in ${grayWait.ms}ms`);

      // (3) Mid-band feather, with solid bg back on. First measure the
      // patch as decoded raw (filter off, bg still none) and read the
      // sampled key back, so the expected blend uses the actual colours
      // the processor sees: dist(key,patch) in the 60..110 feather band,
      // mix=(110-dist)/50 toward the bg colour.
      // REGRESSION test for the inverted-blend bug: the mix must grow
      // toward the KEY colour (more bg closer to the key). An inverted
      // mix would put ~72% bg on this patch instead of ~28% and land far
      // outside the +-25 tolerance, so this fails loudly if it flips.
      await setFxSelect(alicePage, '#fx-filter', 'none');
      const rawSpec = { id: 'lobby-preview', points: [[0.05, 0.05], FX_PATCH_REL] };
      const rawWait = await pollPixels(alicePage, rawSpec, (s) => {
        const [r, g] = s.pixels[0];
        return g > 150 && g > r + 50;
      }, 5_000);
      const rawPx = rawWait.value?.pixels || (await samplePixels(alicePage, rawSpec))?.pixels;
      const measuredPatch = rawPx?.[1] || [0, 180, 60];
      const keyHex = await alicePage.evaluate(() => document.querySelector('#fx-key')?.value ?? null).catch(() => null);
      const keyRgb = fxHexToRgb(keyHex) || [0, 255, 0];
      const patchDist = Math.hypot(measuredPatch[0] - keyRgb[0], measuredPatch[1] - keyRgb[1], measuredPatch[2] - keyRgb[2]);
      const mix = Math.max(0, Math.min(1, (110 - patchDist) / (110 - 60)));
      const expectedPatch = [59, 130, 246].map((bgc, i) => Math.round(bgc * mix + measuredPatch[i] * (1 - mix)));
      await setFxSelect(alicePage, '#fx-bg', 'solid');
      const patchSpec = { id: 'lobby-preview', points: [FX_PATCH_REL] };
      const midWait = await pollPixels(alicePage, patchSpec, (s) => fxWithin(s.pixels[0], expectedPatch, 25), 5_000);
      fxMidDone = true;
      const midPx = midWait.value?.pixels?.[0] || (await samplePixels(alicePage, patchSpec))?.pixels?.[0];
      check('fx-midband-blend', rawWait.ok && midWait.ok,
        `REGRESSION inverted-blend; patch raw=${fxRgbStr(measuredPatch)} (nominal (0,180,60)), key=${fxRgbStr(keyRgb)} (${keyHex}), dist=${patchDist.toFixed(1)} in feather band 60..110, bg mix=(110-dist)/50=${mix.toFixed(2)} (nominal key (0,255,0): dist~96 mix~0.28 expected ~(17,166,112)); expected=${fxRgbStr(expectedPatch)}; sampled with solid on=${fxRgbStr(midPx)} within +-25/channel (observed in ${midWait.ms}ms; raw settled first=${rawWait.ok})`);
    } catch (err) {
      // Best effort: leave Alice solid-keyed for the Join below.
      try {
        await setFxSelect(alicePage, '#fx-filter', 'none');
        await setFxSelect(alicePage, '#fx-bg', 'solid');
      } catch { /* noop */ }
      if (!fxSolidDone) check('fx-lobby-solid-keying', false, `camera STUBBED canvas scene; exception: ${err.message}`);
      if (!fxGrayDone) check('fx-lobby-grayscale', false, `exception: ${err.message}`);
      if (!fxMidDone) check('fx-midband-blend', false, `exception: ${err.message}`);
    }
  }

  aliceJoinAt = performance.now();
  await alicePage.click('#btn-join-call');
  const aliceJoined = await waitFor('alice-joined', async () => {
    const s = await alicePage.evaluate(SELF_PROBE);
    return s.callVisible && s.conn === 'Connected' && s.self?.videoWidth > 0 && s.self?.readyState >= 2 && s.self?.liveTracks > 0 ? s : null;
  }, 15_000, 200);
  if (!check('alice-join-call-connected', aliceJoined.ok,
    aliceJoined.ok
      ? `call view visible, conn=Connected, self video ${aliceJoined.value.self.videoWidth}x${aliceJoined.value.self.videoHeight} liveTrack, join->connected ${Math.round(performance.now() - aliceJoinAt)}ms`
      : `self=${JSON.stringify((await alicePage.evaluate(SELF_PROBE).catch(() => null))?.self)} conn=${(await alicePage.evaluate(SELF_PROBE).catch(() => null))?.conn}`)) {
    throw new Error('alice join failed');
  }

  // ---- Bob: invite URL -> lobby -> enable -> join ----
  const bob = await newClient('bob');
  bobPage = bob.page;

  await bobPage.goto(`${BASE}/r/${roomId}`, { waitUntil: 'domcontentloaded' });
  await bobPage.locator('#view-lobby').waitFor({ state: 'visible' });
  await bobPage.fill('#lobby-name', 'Bob');
  await bobPage.click('#btn-enable-media');
  const bobPreview = await waitFor('bob-preview', async () => {
    const s = await bobPage.evaluate(SELF_PROBE);
    return s.preview && s.preview.videoWidth > 0 && s.preview.readyState >= 2 && s.preview.liveTracks > 0 ? s : null;
  }, 10_000, 200);
  if (!check('bob-lobby-enable-media', bobPreview.ok,
    bobPreview.ok ? `preview ${bobPreview.value.preview.videoWidth}x${bobPreview.value.preview.videoHeight} readyState=${bobPreview.value.preview.readyState}` : 'lobby preview never became live')) {
    throw new Error('bob enable media failed');
  }

  bobJoinAt = performance.now();
  await bobPage.click('#btn-join-call');
  const bobJoined = await waitFor('bob-joined', async () => {
    const s = await bobPage.evaluate(SELF_PROBE);
    return s.callVisible && s.conn === 'Connected' && s.self?.videoWidth > 0 && s.self?.readyState >= 2 && s.self?.liveTracks > 0 ? s : null;
  }, 15_000, 200);
  if (!check('bob-join-call-connected', bobJoined.ok,
    bobJoined.ok
      ? `call view visible, conn=Connected, self video ${bobJoined.value.self.videoWidth}x${bobJoined.value.self.videoHeight} liveTrack`
      : `self=${JSON.stringify((await bobPage.evaluate(SELF_PROBE).catch(() => null))?.self)} conn=${(await bobPage.evaluate(SELF_PROBE).catch(() => null))?.conn}`)) {
    throw new Error('bob join failed');
  }

  // ---- Both sides: remote video live within 10s of Bob's join ----
  // (Alice joined first, so her remote frame can only arrive after Bob
  // publishes; both first-frame times are therefore measured from Bob's
  // Join click, and Alice's is also reported from her own Join click.)
  const remote = { aliceSeesBob: null, bobSeesAlice: null };
  const remoteStart = bobJoinAt;
  const remoteWait = await waitFor('both-remotes', async () => {
    if (!remote.aliceSeesBob) {
      const p = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
      if (p?.present && p.readyState >= 2 && p.videoWidth > 0) remote.aliceSeesBob = { probe: p, msFromBobJoin: Math.round(performance.now() - remoteStart) };
    }
    if (!remote.bobSeesAlice) {
      const p = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
      if (p?.present && p.readyState >= 2 && p.videoWidth > 0) remote.bobSeesAlice = { probe: p, msFromBobJoin: Math.round(performance.now() - remoteStart) };
    }
    return remote.aliceSeesBob && remote.bobSeesAlice ? true : null;
  }, 10_000, 200);

  const aR = remote.aliceSeesBob;
  const bR = remote.bobSeesAlice;
  check('alice-remote-video-bob', !!aR,
    aR ? `readyState=${aR.probe.readyState} ${aR.probe.videoWidth}x${aR.probe.videoHeight} first-frame join->remote=${aR.msFromBobJoin}ms (from Alice own Join click=${aR.msFromBobJoin + Math.round(bobJoinAt - aliceJoinAt)}ms, incl. wait for Bob to finish joining)` : 'no live Bob video tile on Alice within 10s');
  check('bob-remote-video-alice', !!bR,
    bR ? `readyState=${bR.probe.readyState} ${bR.probe.videoWidth}x${bR.probe.videoHeight} first-frame join->remote=${bR.msFromBobJoin}ms` : 'no live Alice video tile on Bob within 10s');
  if (!remoteWait.ok) console.log('WARN both-remotes not fully ready within 10s; continuing to gather remaining evidence');

  // Screenshots: each side with the other's tile on screen.
  try {
    await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-view-with-bob.png') });
    await bobPage.screenshot({ path: path.join(SHOTS_DIR, 'bob-view-with-alice.png') });
    console.log(`screenshots: ${SHOTS_DIR}/alice-view-with-bob.png , ${SHOTS_DIR}/bob-view-with-alice.png`);
  } catch (err) {
    console.log(`screenshot failed: ${err.message}`);
  }

  // ---- Remote track stats: bytesReceived if reachable, else frame proof ----
  if (aR && bR) {
    const reachA = await probeStatsReachability(alicePage);
    const sampleFrames = async (page, name) => {
      const first = await page.evaluate(REMOTE_PROBE, name);
      await sleep(1000);
      const second = await page.evaluate(REMOTE_PROBE, name);
      return { first, second };
    };
    const sBob = await sampleFrames(alicePage, 'Bob');
    const sAlice = await sampleFrames(bobPage, 'Alice');
    const delta = (s) => ({
      frames: (s.second.frames ?? 0) - (s.first.frames ?? 0),
      time: +(((s.second.currentTime ?? 0) - (s.first.currentTime ?? 0)).toFixed(3)),
    });
    const dBob = delta(sBob);
    const dAlice = delta(sAlice);
    const live = dBob.frames > 0 && dAlice.frames > 0 && dBob.time > 0.5 && dAlice.time > 0.5;
    check('remote-track-stats-live-frames',
      live,
      `LiveKit room/track stats not exposed on window (globals reachable: ${JSON.stringify(reachA.globals)}, track.getStats=${reachA.trackGetStats}) so bytesReceived is not directly readable; `
      + `proxy evidence over 1s -- Alice receives Bob: +${dBob.frames} frames, +${dBob.time}s playback; Bob receives Alice: +${dAlice.frames} frames, +${dAlice.time}s playback (bytesReceived>0 implied by decoded frames)`);
  } else {
    check('remote-track-stats-live-frames', false, 'skipped: a remote video never became live, so no decoded-frame evidence exists');
  }

  // ---- Stage-3: avatar hidden while remote video live ----
  try {
    const avatarWait = await waitFor('avatar-hidden-live-video', async () => {
      const a = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
      const b = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
      const ok = (p) => p?.present && p.readyState >= 2 && p.videoWidth > 0 && (p.avatarHidden === true || p.avatarDisplay === 'none');
      return ok(a) && ok(b) ? { a, b } : null;
    }, 5_000, 200);
    if (avatarWait.ok) {
      const { a, b } = avatarWait.value;
      check('stage3-avatar-hidden-when-video-live', true,
        `Alice sees Bob: readyState=${a.readyState} ${a.videoWidth}x${a.videoHeight} avatarHidden=${a.avatarHidden} display=${a.avatarDisplay}; Bob sees Alice: readyState=${b.readyState} ${b.videoWidth}x${b.videoHeight} avatarHidden=${b.avatarHidden} display=${b.avatarDisplay} (observed in ${avatarWait.ms}ms)`);
    } else {
      const a = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
      const b = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
      check('stage3-avatar-hidden-when-video-live', false,
        `Alice/Bob probes: ${JSON.stringify({ a: a && { readyState: a.readyState, videoWidth: a.videoWidth, avatarHidden: a.avatarHidden, avatarDisplay: a.avatarDisplay }, b: b && { readyState: b.readyState, videoWidth: b.videoWidth, avatarHidden: b.avatarHidden, avatarDisplay: b.avatarDisplay } })}`);
    }
  } catch (err) {
    check('stage3-avatar-hidden-when-video-live', false, `exception: ${err.message}`);
  }

  // ---- Stage-3: chat, XSS-literal payload, unread badge, reply ----
  {
    let chat1Done = false;
    let chat2Done = false;
    try {
      const payload = 'hello from bob <script>alert(1)</script>';
      const dialogsBefore = dialogs.length;
      const aliceBefore = await alicePage.evaluate(CHAT_PROBE);
      await bobPage.click('#btn-chat');
      const bobPanel = await waitFor('bob-chat-open', async () => {
        const p = await bobPage.evaluate(CHAT_PROBE).catch(() => null);
        return p?.panelVisible ? p : null;
      }, 5_000, 200);
      await bobPage.fill('#chat-input', payload);
      const bobSendAt = performance.now();
      await bobPage.click('#btn-send-chat');
      const unreadWait = await waitFor('alice-chat-unread', async () => {
        const p = await alicePage.evaluate(CHAT_PROBE).catch(() => null);
        return p && p.panelHidden === true && p.unreadHidden === false && p.unreadCount >= 1 ? p : null;
      }, 5_000, 200);
      const unreadMs = Math.round(performance.now() - bobSendAt);
      // Open Alice's chat (this clears the badge by design) and read the message.
      const alicePanelNow = await alicePage.evaluate(CHAT_PROBE).catch(() => null);
      if (!alicePanelNow?.panelVisible) await alicePage.click('#btn-chat');
      const aliceMsgWait = await waitFor('alice-chat-msg', async () => {
        const p = await alicePage.evaluate(CHAT_PROBE).catch(() => null);
        const m = p?.messages.find((x) => x.text === payload);
        return m ? { p, m } : null;
      }, 5_000, 200);
      const aliceFinal = await alicePage.evaluate(CHAT_PROBE).catch(() => null);
      const msg = aliceMsgWait.value?.m || aliceFinal?.messages.find((x) => x.text === payload) || null;
      const newDialogs = dialogs.slice(dialogsBefore);
      chat1Done = true;
      check('stage3-chat-bob-to-alice-xss-safe-unread',
        !!bobPanel.ok && unreadWait.ok && !!msg && msg.sender === 'Bob' && aliceBefore.panelHidden === true
          && (aliceFinal?.scriptElementsInChat ?? -1) === 0 && newDialogs.length === 0,
        `Bob panel open=${bobPanel.ok}; Alice closed before=${aliceBefore.panelHidden === true}; unread badge>=1 while closed=${unreadWait.ok} (badge=${unreadWait.value?.unreadText ?? '?'}, after ${unreadMs}ms from Bob send); sender=${msg?.sender ?? '(none)'}; rendered text=${JSON.stringify(msg?.text ?? null)} (exact payload match=${msg?.text === payload}); script elements in #chat-messages=${aliceFinal?.scriptElementsInChat ?? '?'}; dialogs=${newDialogs.length ? newDialogs.join(' | ') : 'none'}`);
      try { await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-chat-open.png') }); } catch { /* noop */ }
      try { await bobPage.screenshot({ path: path.join(SHOTS_DIR, 'bob-chat-open.png') }); } catch { /* noop */ }

      await alicePage.fill('#chat-input', 'hi bob');
      await alicePage.click('#btn-send-chat');
      const bobRecvWait = await waitFor('bob-chat-reply', async () => {
        const p = await bobPage.evaluate(CHAT_PROBE).catch(() => null);
        const m = p?.messages.find((x) => x.text === 'hi bob');
        return m ? { p, m } : null;
      }, 5_000, 200);
      chat2Done = true;
      check('stage3-chat-alice-reply-to-bob', bobRecvWait.ok && bobRecvWait.value?.m?.sender === 'Alice',
        `Bob received Alice reply=${bobRecvWait.ok} sender=${bobRecvWait.value?.m?.sender ?? '(none)'} text=${JSON.stringify(bobRecvWait.value?.m?.text ?? null)} in ${bobRecvWait.ms}ms`);
    } catch (err) {
      if (!chat1Done) check('stage3-chat-bob-to-alice-xss-safe-unread', false, `exception: ${err.message}`);
      if (!chat2Done) check('stage3-chat-alice-reply-to-bob', false, `exception: ${err.message}`);
    }
  }

  // ---- Stage-3: reaction float on Bob's Alice tile ----
  try {
    await alicePage.click('#btn-react');
    await alicePage.locator('#reaction-popover').waitFor({ state: 'visible', timeout: 5_000 });
    const reactAt = performance.now();
    await alicePage.locator('.reaction-btn[data-emoji="👍"]').click();
    const reactWait = await waitFor('bob-reaction-float', async () => {
      const p = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
      return p?.present && p.reactionFloats?.includes('👍') ? p : null;
    }, 5_000, 100);
    if (reactWait.ok) {
      try { await bobPage.screenshot({ path: path.join(SHOTS_DIR, 'bob-reaction-on-alice-tile.png') }); } catch { /* noop */ }
    }
    check('stage3-reaction-thumbsup-on-bob-alice-tile', reactWait.ok,
      reactWait.ok
        ? `👍 visible in Bob's Alice tile .reaction-float=${JSON.stringify(reactWait.value.reactionFloats)} within ${Math.round(performance.now() - reactAt)}ms of Alice popover click (float lasts ~2.6s in app.js; poll 100ms)`
        : `no 👍 .reaction-float on Bob's Alice tile within 5s; last probe=${JSON.stringify(await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null))}`);
  } catch (err) {
    check('stage3-reaction-thumbsup-on-bob-alice-tile', false, `exception: ${err.message}`);
  }

  // ---- Stage-3: hand raise / lower reflected on Alice's Bob tile ----
  {
    let handRaiseDone = false;
    let handLowerDone = false;
    try {
      await bobPage.click('#btn-hand');
      const raiseWait = await waitFor('alice-hand-badge-show', async () => {
        const p = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
        return p?.present && p.handBadgeHidden === false && p.handBadgeDisplay !== 'none' ? p : null;
      }, 5_000, 200);
      handRaiseDone = true;
      check('stage3-hand-raise-visible-on-alice', raiseWait.ok,
        raiseWait.ok
          ? `Alice's Bob tile .hand-badge visible (hidden=${raiseWait.value.handBadgeHidden} display=${raiseWait.value.handBadgeDisplay} text=${JSON.stringify(raiseWait.value.handBadgeText)}) in ${raiseWait.ms}ms`
          : `hand badge never visible on Alice's Bob tile within 5s; probe=${JSON.stringify(await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null))}`);
      if (raiseWait.ok) {
        try { await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-hand-badge-on-bob-tile.png') }); } catch { /* noop */ }
      }
      await bobPage.click('#btn-hand');
      const lowerWait = await waitFor('alice-hand-badge-hide', async () => {
        const p = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
        return p?.present && (p.handBadgeHidden === true || p.handBadgeDisplay === 'none') ? p : null;
      }, 5_000, 200);
      handLowerDone = true;
      check('stage3-hand-lower-clears-on-alice', lowerWait.ok,
        lowerWait.ok
          ? `badge gone after Bob lowered (hidden=${lowerWait.value.handBadgeHidden} display=${lowerWait.value.handBadgeDisplay}) in ${lowerWait.ms}ms`
          : `hand badge still visible after Bob lowered; probe=${JSON.stringify(await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null))}`);
    } catch (err) {
      if (!handRaiseDone) check('stage3-hand-raise-visible-on-alice', false, `exception: ${err.message}`);
      if (!handLowerDone) check('stage3-hand-lower-clears-on-alice', false, `exception: ${err.message}`);
    }
  }

  // ---- Stage-3: screen share (capture STUBBED, UI/publish/stop real) ----
  {
    let shareStartDone = false;
    let shareStopDone = false;
    try {
      const stubInstalled = await alicePage.evaluate(() => window.__loopcall_s3_screen_stub === true).catch(() => false);
      const shareAt = performance.now();
      await alicePage.click('#btn-share');
      const bobShareWait = await waitFor('bob-share-tile', async () => {
        const p = await bobPage.evaluate(SHARE_PROBE, 'Alice').catch(() => null);
        return p?.present && p.readyState >= 2 && p.videoWidth > 0 ? p : null;
      }, 10_000, 200);
      const pillWait = await waitFor('alice-share-pill', async () => {
        const p = await alicePage.evaluate(SHARE_PILL_PROBE).catch(() => null);
        return p?.pillVisible ? p : null;
      }, 5_000, 200);
      const shareMs = Math.round(performance.now() - shareAt);
      shareStartDone = true;
      check('stage3-screen-share-alice-to-bob (screen capture STUBBED, UI/publish path real)',
        bobShareWait.ok && pillWait.ok && stubInstalled === true,
        `screen capture STUBBED via canvas.captureStream(10) addInitScript (stubInstalled=${stubInstalled}); UI/publish path real. Bob .tile.share-tile=${bobShareWait.ok} (${bobShareWait.value?.videoWidth ?? '?'}x${bobShareWait.value?.videoHeight ?? '?'} readyState=${bobShareWait.value?.readyState ?? '?'} srcObject=${bobShareWait.value?.hasSrcObject ?? '?'} liveVideoTracks=${bobShareWait.value?.liveVideoTracks ?? '?'} class=${bobShareWait.value?.tileClass ?? '?'} name=${bobShareWait.value?.name ?? '?'}); Alice #share-pill visible=${pillWait.ok} btnText=${pillWait.value?.btnText ?? '?'} pressed=${pillWait.value?.btnPressed ?? '?'}; in ${shareMs}ms`);
      try { await bobPage.screenshot({ path: path.join(SHOTS_DIR, 'bob-screen-share-tile.png') }); } catch { /* noop */ }
      try { await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-sharing-pill.png') }); } catch { /* noop */ }

      const stopBtn = alicePage.locator('#btn-stop-share');
      if (await stopBtn.isVisible().catch(() => false)) await stopBtn.click();
      else await alicePage.click('#btn-share');
      const stopWait = await waitFor('bob-share-tile-removed', async () => {
        const p = await bobPage.evaluate(SHARE_PROBE, 'Alice').catch(() => null);
        return p && !p.present && p.count === 0 ? p : null;
      }, 10_000, 200);
      shareStopDone = true;
      check('stage3-screen-share-stop-removes-bob-tile', stopWait.ok,
        stopWait.ok
          ? `Bob .tile.share-tile removed after Alice stopped sharing via pill/button in ${stopWait.ms}ms (count=${stopWait.value.count})`
          : `share tile still present on Bob; probe=${JSON.stringify(await bobPage.evaluate(SHARE_PROBE, 'Alice').catch(() => null))}`);
    } catch (err) {
      if (!shareStartDone) check('stage3-screen-share-alice-to-bob (screen capture STUBBED, UI/publish path real)', false, `screen capture STUBBED, UI/publish path real; exception: ${err.message}`);
      if (!shareStopDone) check('stage3-screen-share-stop-removes-bob-tile', false, `exception: ${err.message}`);
    }
  }

  // ---- Stage-3: stats panel remote resolution + fps, then close ----
  try {
    await alicePage.click('#btn-stats');
    const statsWait = await waitFor('alice-stats-remote-row', async () => {
      const data = await alicePage.evaluate(() => ({
        panelVisible: (() => { const el = document.querySelector('#stats-panel'); return !!(el && !el.hidden); })(),
        rows: [...document.querySelectorAll('#stats-list .stats-row')].map((r) => r.textContent),
      })).catch(() => null);
      const remoteRow = data?.rows.find((t) => t.includes('Bob') && !t.includes('(you)'));
      return data?.panelVisible && remoteRow && /(\d{2,4})×(\d{2,4})/.test(remoteRow) && /(\d+)\s*fps/.test(remoteRow) ? { rows: data.rows, remoteRow } : null;
    }, 5_000, 250);
    if (statsWait.ok) {
      try { await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-stats-panel.png') }); } catch { /* noop */ }
    }
    let panelClosed = false;
    try {
      await alicePage.click('#btn-close-stats', { timeout: 3_000 });
      const closeWait = await waitFor('stats-panel-closed', async () => {
        const hidden = await alicePage.evaluate(() => document.querySelector('#stats-panel')?.hidden ?? null).catch(() => null);
        return hidden === true ? true : null;
      }, 3_000, 200);
      panelClosed = closeWait.ok;
    } catch { /* panelClosed stays false */ }
    check('stage3-stats-remote-resolution-fps', statsWait.ok && panelClosed,
      statsWait.ok
        ? `remote row=${JSON.stringify(statsWait.value.remoteRow)} (resolution+fps matched) observed in ${statsWait.ms}ms; all rows=${JSON.stringify(statsWait.value.rows)}; panel closed after=${panelClosed}`
        : `no Bob remote row with resolution+fps within 5s; panelClosed=${panelClosed}`);
  } catch (err) {
    check('stage3-stats-remote-resolution-fps', false, `exception: ${err.message}`);
  }

  // ---- Stage-8 fx (in-call): join-with-effect remote, sepia, restore ----
  // Runs after the Stage-3 checks and BEFORE mute/leave, so leave stays
  // last. Alice has had solid bg on since the lobby segment above.
  {
    let fxJoinDone = false;
    let fxSepiaDone = false;
    let fxRawDone = false;
    try {
      // (4) Bob's view of Alice, who joined with solid-blue still on.
      const joinFxSpec = { tile: 'Alice', points: [[0.05, 0.05], [0.5, 0.5]] };
      const joinFxWait = await pollPixels(bobPage, joinFxSpec,
        (s) => fxWithin(s.pixels[0], [59, 130, 246], 30) && fxWithin(s.pixels[1], [255, 119, 0], 30), 10_000);
      fxJoinDone = true;
      const joinFxPx = joinFxWait.value?.pixels || (await samplePixels(bobPage, joinFxSpec))?.pixels;
      check('fx-join-with-effect-remote', joinFxWait.ok,
        `Bob's Alice tile corner=${fxRgbStr(joinFxPx?.[0])} expected (59,130,246)+-30; centre=${fxRgbStr(joinFxPx?.[1])} expected (255,119,0)+-30 (codec tolerance; Alice joined with solid bg on); observed in ${joinFxWait.ms}ms; tile=${joinFxWait.value?.videoWidth ?? '?'}x${joinFxWait.value?.videoHeight ?? '?'}`);

      // (5) Mid-call sepia via the call UI (#btn-effects opens the docked
      // panel). B>=50 distinguishes sepia'd orange (~113) from raw orange
      // (B~0), which would otherwise satisfy R>G>B / R-B>=40 immediately.
      await alicePage.click('#btn-effects');
      await setFxSelect(alicePage, '#fx-filter', 'sepia');
      const sepiaSpec = { tile: 'Alice', points: [[0.5, 0.5]] };
      const sepiaWait = await pollPixels(bobPage, sepiaSpec, (s) => {
        const [r, g, b] = s.pixels[0];
        return r > g && g > b && (r - b) >= 40 && b >= 50;
      }, 10_000);
      fxSepiaDone = true;
      const sepiaPx = sepiaWait.value?.pixels?.[0] || (await samplePixels(bobPage, sepiaSpec))?.pixels?.[0];
      check('fx-midcall-sepia-toggle', sepiaWait.ok,
        `Alice set filter=sepia via call UI; Bob remote Alice centre=${fxRgbStr(sepiaPx)} expected R>G>B with R-B>=40 and B>=50 (sepia-ish; raw orange B~0 ruled out); observed in ${sepiaWait.ms}ms`);

      // (6) Toggle everything off: Bob's corner must come back raw green.
      await setFxSelect(alicePage, '#fx-filter', 'none');
      await setFxSelect(alicePage, '#fx-bg', 'none');
      const rawCornerSpec = { tile: 'Alice', points: [[0.05, 0.05]] };
      const rawWait = await pollPixels(bobPage, rawCornerSpec, (s) => {
        const [r, g] = s.pixels[0];
        return g > 150 && g > r + 50;
      }, 10_000);
      fxRawDone = true;
      const rawCornerPx = rawWait.value?.pixels?.[0] || (await samplePixels(bobPage, rawCornerSpec))?.pixels?.[0];
      check('fx-toggle-off-restores-raw', rawWait.ok,
        `Alice set filter=none + bg=none; Bob remote Alice corner=${fxRgbStr(rawCornerPx)} expected green-dominant raw G>150 and G>R+50 (raw corner ~(0,255,0) pre-codec); observed in ${rawWait.ms}ms`);
      // Close the effects panel again so the mute/leave finale runs in the
      // same UI state as before Stage-8. Best effort only.
      const fxPressed = await alicePage.evaluate(() => document.querySelector('#btn-effects')?.getAttribute('aria-pressed')).catch(() => null);
      if (fxPressed === 'true') await alicePage.click('#btn-effects').catch(() => { /* noop */ });
    } catch (err) {
      try {
        await setFxSelect(alicePage, '#fx-filter', 'none');
        await setFxSelect(alicePage, '#fx-bg', 'none');
      } catch { /* noop */ }
      if (!fxJoinDone) check('fx-join-with-effect-remote', false, `exception: ${err.message}`);
      if (!fxSepiaDone) check('fx-midcall-sepia-toggle', false, `exception: ${err.message}`);
      if (!fxRawDone) check('fx-toggle-off-restores-raw', false, `exception: ${err.message}`);
    }
  }

  // ---- Alice mutes -> Bob's Alice tile must show muted within 5s ----
  const preMute = await waitFor('bob-alice-unmuted', async () => {
    const p = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
    return p?.present && p.micMuted === 'false' ? p : null;
  }, 5_000, 200);
  console.log(`bob tile for Alice before mute: micMuted=${preMute.value?.micMuted ?? '(never observed false)'} label=${preMute.value?.micLabel ?? '-'}`);

  await alicePage.click('#btn-mic');
  const aliceMutedSelf = await waitFor('alice-mute-self', async () => {
    const s = await alicePage.evaluate(SELF_PROBE);
    return s.micPressed === 'true' ? s : null;
  }, 5_000, 200);
  const bobSeesMute = await waitFor('bob-sees-mute', async () => {
    const p = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
    return p?.present && p.micMuted === 'true' ? p : null;
  }, 5_000, 200);
  check('alice-mute-reflected-on-bob', bobSeesMute.ok && aliceMutedSelf.ok,
    `Alice #btn-mic aria-pressed=true=${aliceMutedSelf.ok}; Bob tile data-muted=true within 5s=${bobSeesMute.ok} (label=${bobSeesMute.value?.micLabel ?? '-'}, observed after ${bobSeesMute.ms}ms; pre-mute data-muted=false observed=${preMute.ok})`);

  // ---- Alice leaves -> Bob tile removed, Alice back at landing ----
  await alicePage.click('#btn-leave');
  const leaveWait = await waitFor('leave-propagates', async () => {
    const bobProbe = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
    const aliceState = await alicePage.evaluate(SELF_PROBE).catch(() => null);
    const aliceHome = aliceState?.landingVisible && new URL(alicePage.url()).pathname === '/';
    return bobProbe && !bobProbe.present && aliceHome ? { bobProbe, aliceState } : null;
  }, 10_000, 250);
  check('alice-leave-propagates', leaveWait.ok,
    leaveWait.ok
      ? `Bob: Alice tile removed; Alice: back at landing (${alicePage.url()}) -- both within ${leaveWait.ms}ms of Leave click`
      : `bobProbe=${JSON.stringify(await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null))} aliceUrl=${alicePage.url()} alice=${JSON.stringify(await alicePage.evaluate(SELF_PROBE).catch(() => null))}`);
} catch (err) {
  check('harness-completed', false, `exception: ${err.message}`);
  // Best-effort failure screenshots (not committed).
  try {
    if (alicePage) await alicePage.screenshot({ path: path.join(SHOTS_DIR, 'alice-view-failure.png') });
    if (bobPage) await bobPage.screenshot({ path: path.join(SHOTS_DIR, 'bob-view-failure.png') });
  } catch { /* noop */ }
} finally {
  await cleanup();
  // Ports we own must be free; the unrelated :3000 app must still answer TCP.
  const portChecks = [];
  for (const p of [...LIVEKIT_PORTS_TCP, APP_PORT]) {
    const w = await waitFor(`port-${p}-free`, async () => !(await tcpOpen(p, 300)), 5_000, 250);
    portChecks.push(`tcp:${p}=${w.ok ? 'free' : 'STILL OPEN'}`);
  }
  const udpFree = await waitFor(`udp-${LIVEKIT_UDP_PORT}-free`, () => udpBindable(LIVEKIT_UDP_PORT), 5_000, 250);
  portChecks.push(`udp:${LIVEKIT_UDP_PORT}=${udpFree.ok ? 'free' : 'STILL BOUND'}`);
  const p3000 = await tcpOpen(3000, 1000);
  portChecks.push(`tcp:3000(unrelated)=${p3000 ? 'still up' : 'DOWN'}`);
  check('cleanup-ports', portChecks.every((s) => !s.includes('STILL') && !s.includes('DOWN')),
    `${portChecks.join(' ')}; killed only tracked PIDs (livekit pid=${children.livekit?.pid}, app pid=${children.app?.pid})`);
  const anyFail = results.some((r) => !r.pass);
  printSummaryAndExit(anyFail ? 1 : 0);
}
