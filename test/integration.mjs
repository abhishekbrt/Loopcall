// LoopCall Stage-2 integration gate: two real browser clients, one room.
//
//   Alice creates a room from the landing page, enables camera/mic in the
//   lobby and joins. Bob opens the invite URL, does the same. Each side
//   must see the other's video, Alice's mute must show on Bob's tile, and
//   Alice leaving must remove her tile on Bob's side (and return Alice to
//   the landing view).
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
//   - the LiveKit Room object is module-scoped in app.js (not on window),
//     so RTCRtpReceiver "bytesReceived" stats are not reachable from the
//     page. The stats check therefore falls back to DOM evidence that
//     bytes really arrived and decoded: getVideoPlaybackQuality()
//     totalVideoFrames advancing + currentTime advancing over a 1s sample,
//     on top of readyState>=2 / videoWidth>0. This limitation is printed
//     by the check itself rather than silently claiming raw byte counts.

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'http://localhost:3001';
const APP_PORT = 3001;
const LIVEKIT_PORTS_TCP = [7880, 7881];
const CHROME = '/opt/devbox-tools/remote-browser/current/chrome-linux64/chrome';
const SPIKE_LIVEKIT = '/tmp/loopcall-spike/tools/livekit-server';
const SHOTS_DIR = '/tmp/loopcall-qa-shots';
const WATCHDOG_MS = 120_000;

const results = [];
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
  console.log('FAIL watchdog -- exceeded 120s, tearing down tracked processes');
  results.push({ name: 'watchdog-120s', pass: false, detail: 'overall harness timeout' });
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
  if (!(await udpBindable(7882))) preBusy.push('udp:7882');
  if (!check('ports-free-before-start', preBusy.length === 0,
    preBusy.length ? `already busy: ${preBusy.join(', ')} (refusing to touch foreign processes)` : '7880/7881/7882/3001 free')) {
    throw new Error('precondition: port busy');
  }

  // LiveKit dev binary.
  let livekitBin = SPIKE_LIVEKIT;
  if (!existsSync(livekitBin)) {
    console.log('spike binary not found, running scripts/setup-livekit.sh ...');
    execFileSync('bash', [path.join(ROOT, 'scripts/setup-livekit.sh')], { cwd: ROOT, stdio: 'inherit' });
    livekitBin = path.join(ROOT, 'tools/livekit-server');
  }
  const livekit = spawnTracked('livekit', livekitBin, ['--dev'], { cwd: ROOT });
  console.log(`livekit pid=${livekit.pid} bin=${livekitBin}`);
  const lkUp = await waitFor('livekit-7880', () => tcpOpen(LIVEKIT_PORTS_TCP[0], 300), 15_000, 250);
  if (!check('livekit-start', lkUp.ok, `pid=${livekit.pid} port7880 open=${lkUp.ok} in ${lkUp.ms}ms`)) {
    throw new Error('livekit did not open 7880');
  }

  // App server on 3001.
  const app = spawnTracked('app', process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(APP_PORT) },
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
  const udpFree = await waitFor('udp-7882-free', () => udpBindable(7882), 5_000, 250);
  portChecks.push(`udp:7882=${udpFree.ok ? 'free' : 'STILL BOUND'}`);
  const p3000 = await tcpOpen(3000, 1000);
  portChecks.push(`tcp:3000(unrelated)=${p3000 ? 'still up' : 'DOWN'}`);
  check('cleanup-ports', portChecks.every((s) => !s.includes('STILL') && !s.includes('DOWN')),
    `${portChecks.join(' ')}; killed only tracked PIDs (livekit pid=${children.livekit?.pid}, app pid=${children.app?.pid})`);
  const anyFail = results.some((r) => !r.pass);
  printSummaryAndExit(anyFail ? 1 : 0);
}
