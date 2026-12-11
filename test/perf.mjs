// LoopCall Stage-7 performance baseline harness (speed).
//
// Self-booting: starts its OWN LiveKit (alt ports 7883 tcp signaling,
// 7884 ICE/TCP, 7885 ICE/UDP mux via a config copy in /tmp) and its own
// app server (PORT=3002, LIVEKIT_URL=ws://localhost:7883, devkey/secret),
// then measures, on this devbox over loopback with fake media:
//
//   1. Cold landing load      N=10 fresh contexts, cache disabled via CDP
//   2. Token latency          N=50 sequential POST /token (create), Node fetch
//   3. Join -> first frame    N=20 paired Alice/Bob runs, fresh contexts/run
//   4. Steady state           stats panel values captured on the last run
//   5. Repeat-visit landing   N=5 reloads in one context, cache enabled
//
// This is a BASELINE harness only: it makes no app/server changes and
// claims no optimizations. Absolute numbers are loopback + headless-CPU
// render numbers, NOT WAN-representative (see PR body caveats).
//
// Port/limiter notes:
//  - Demo ports (:3000 shooter, :3001 app, :7880 LiveKit) are never
//    touched. Preflight checks only OUR ports (3002/7883/7884/7885);
//    cleanup kills only tracked PIDs spawned by this process.
//  - server.js enforces a per-IP success limiter of 30 token mints/min.
//    A naive 50-token burst (and 60 join-section mints: Alice mints on
//    create -- a token app.js then discards -- and again on join, plus
//    Bob's join mint = 3/pair) would 429. To measure
//    real mint/connect latency instead of limiter behaviour, this
//    harness restarts ITS OWN app server (limiter is in-memory) between
//    batches of <=25 measured tokens, discarding one warm-up token
//    after each restart. Measured samples time only the real request.
//    Restart count is recorded in the results JSON meta.
//
// Env overrides (defaults are the spec Ns): PERF_COLD_N, PERF_TOKEN_N,
// PERF_JOIN_N, PERF_REPEAT_N, LIVEKIT_BIN. Outputs: human table +
// ===PERF_JSON=== summary block on stdout; raw runs to
// /tmp/loopcall-perf-results.json (never committed). 300s watchdog.

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 3002;
const BASE = `http://localhost:${APP_PORT}`;
const LK_TCP_PORTS = [7883, 7884];
const LK_UDP_PORT = 7885;
const LK_CONFIG = '/tmp/loopcall-perf-livekit.yaml';
const RESULTS_PATH = '/tmp/loopcall-perf-results.json';
const CHROME = '/opt/devbox-tools/remote-browser/current/chrome-linux64/chrome';
const WATCHDOG_MS = 300_000;
const POLL_MS = 25;

const N = {
  cold: intEnv('PERF_COLD_N', 10),
  token: intEnv('PERF_TOKEN_N', 50),
  join: intEnv('PERF_JOIN_N', 20),
  repeat: intEnv('PERF_REPEAT_N', 5),
};
function intEnv(name, dflt) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const startedAt = new Date().toISOString();
const startedMono = performance.now();

const children = {}; // label -> ChildProcess (tracked PID only)
let browser = null;
let cleanedUp = false;
let printed = false;
let appRestarts = 0;

const errors = []; // {label, kind, text}
const raw = {
  coldLanding: [],
  tokenLatency: [],
  joinRuns: [],
  repeatVisit: [],
  steadyState: null,
  failures: [],
};

function recordError(label, kind, text) {
  errors.push({ label, kind, text: String(text).slice(0, 300) });
}

// --- stats helpers --------------------------------------------------------
// p95 = nearest-rank (ceil(0.95*n)-th smallest). Median = middle value
// (mean of the two middle values for even n).
function statsOf(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return { n: 0, median: null, p95: null, min: null, max: null };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  const p95 = nums[Math.max(0, Math.ceil(0.95 * nums.length) - 1)];
  return {
    n: nums.length,
    median: round2(median),
    p95: round2(p95),
    min: round2(nums[0]),
    max: round2(nums[nums.length - 1]),
  };
}
const round2 = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const pickStats = (samples, key) => statsOf(samples.map((s) => s?.[key]));
const resourceStats = (samples, resKey, field) =>
  statsOf(samples.map((s) => s?.resources?.[resKey]?.[field]));

// --- process helpers (exact tracked PIDs only, never broad pkill) ---------

function spawnTracked(label, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  children[label] = child;
  const tail = [];
  const keep = (chunk) => {
    const lines = chunk.toString().split('\n').filter(Boolean).map((l) => l.slice(0, 400));
    tail.push(...lines);
    if (tail.length > 80) tail.splice(0, tail.length - 80);
    child._tail = tail;
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.on('error', (err) => recordError(label, 'spawn', err.message));
  return child;
}

async function waitFlag(fn, timeoutMs, intervalMs = 200) {
  const t0 = performance.now();
  let value = null;
  while (performance.now() - t0 < timeoutMs) {
    try { value = await fn(); if (value) return { ok: true, value, ms: Math.round(performance.now() - t0) }; }
    catch { /* keep polling */ }
    await sleep(intervalMs);
  }
  return { ok: false, value, ms: Math.round(performance.now() - t0) };
}

async function killTracked(label) {
  const child = children[label];
  if (!child || !child.pid || child.exitCode !== null || child.signalCode) return;
  const pid = child.pid;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  const exited = await waitFlag(() => child.exitCode !== null || child.signalCode !== null, 5000, 100);
  if (!exited.ok) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await waitFlag(() => child.exitCode !== null || child.signalCode !== null, 3000, 100);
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

async function httpStatus(url) {
  try { return (await fetch(url)).status; } catch { return null; }
}

// --- server boot ----------------------------------------------------------

function resolveLiveKitBin() {
  const candidates = [
    process.env.LIVEKIT_BIN,
    path.join(ROOT, 'tools/livekit-server'),
    '/tmp/loopcall-spike/tools/livekit-server',
    '/home/boxes/loopcall/tools/livekit-server',
  ].filter(Boolean);
  const found = candidates.find((c) => existsSync(c));
  if (found) return found;
  console.log('livekit-server binary not found in candidates, running scripts/setup-livekit.sh ...');
  execFileSync('bash', [path.join(ROOT, 'scripts/setup-livekit.sh')], { cwd: ROOT, stdio: 'inherit' });
  return path.join(ROOT, 'tools/livekit-server');
}

async function startLiveKit() {
  const bin = resolveLiveKitBin();
  // /tmp config copy on alt ports: signaling 7883, ICE/TCP 7884, UDP mux 7885.
  writeFileSync(LK_CONFIG, [
    'port: 7883',
    'log_level: info',
    'rtc:',
    '  tcp_port: 7884',
    '  udp_port: 7885',
    '  use_external_ip: false',
    'keys:',
    '  devkey: secret',
    '',
  ].join('\n'));
  const child = spawnTracked('livekit', bin, ['--config', LK_CONFIG, '--node-ip', '127.0.0.1'], { cwd: ROOT });
  console.log(`livekit pid=${child.pid} bin=${bin} config=${LK_CONFIG} ports=7883/7884/7885`);
  const up = await waitFlag(async () => (await tcpOpen(7883, 300)) && (await tcpOpen(7884, 300)), 15_000, 250);
  if (!up.ok) throw new Error(`livekit did not open 7883/7884 (pid=${child.pid})`);
}

async function startApp() {
  const child = spawnTracked('app', process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      LIVEKIT_URL: 'ws://localhost:7883',
      LIVEKIT_API_KEY: 'devkey',
      LIVEKIT_API_SECRET: 'secret',
    },
  });
  const health = await waitFlag(async () => (await httpStatus(`${BASE}/health`)) === 200, 15_000, 250);
  if (!health.ok) throw new Error(`app /health did not return 200 (pid=${child.pid})`);
  console.log(`app pid=${child.pid} PORT=${APP_PORT} LIVEKIT_URL=ws://localhost:7883 (health in ${health.ms}ms)`);
  return child;
}

async function restartApp() {
  await killTracked('app');
  appRestarts += 1;
  await startApp();
}

// --- page probes (serialized into the page) -------------------------------

const SELF_PROBE = () => {
  const pick = (el) => el && {
    readyState: el.readyState, videoWidth: el.videoWidth, videoHeight: el.videoHeight,
  };
  return {
    conn: document.querySelector('#conn-status-text')?.textContent ?? null,
    callVisible: !!document.querySelector('#view-call') && !document.querySelector('#view-call').hidden,
    preview: pick(document.querySelector('#lobby-preview')),
    self: pick(document.querySelector('#local-preview')),
  };
};

const REMOTE_PROBE = (remoteName) => {
  const tiles = [...document.querySelectorAll('#video-grid .tile')];
  const tile = tiles.find((t) => (t.querySelector('.tile-name')?.textContent || '').includes(remoteName));
  if (!tile) return { present: false, tileCount: tiles.length };
  const video = tile.querySelector('video');
  return {
    present: true,
    readyState: video?.readyState ?? -1,
    videoWidth: video?.videoWidth ?? 0,
    videoHeight: video?.videoHeight ?? 0,
  };
};

const LANDING_TIMING_PROBE = () => {
  const nav = performance.getEntriesByType('navigation')[0] || {};
  const res = performance.getEntriesByType('resource');
  const pick = (suffix) => {
    const e = res.find((r) => r.name.endsWith(suffix));
    if (!e) return null;
    return {
      transferSize: e.transferSize ?? null,
      decodedBodySize: e.decodedBodySize ?? null,
      encodedBodySize: e.encodedBodySize ?? null,
      durationMs: Math.round(e.duration * 100) / 100,
    };
  };
  return {
    domContentLoadedMs: nav.domContentLoadedEventEnd ?? null,
    loadMs: nav.loadEventEnd ?? null,
    responseEndMs: nav.responseEnd ?? null,
    documentTransferSize: nav.transferSize ?? null,
    documentDecodedBodySize: nav.decodedBodySize ?? null,
    requestCount: res.length + 1, // resources + document navigation
    resources: {
      appJs: pick('/app.js'),
      stylesCss: pick('/styles.css'),
      vendor: pick('/vendor/livekit-client.esm.mjs'),
    },
  };
};

function attachPageLogging(page, label) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') recordError(label, 'console.error', msg.text());
  });
  page.on('pageerror', (err) => recordError(label, 'pageerror', err.message));
  page.on('requestfailed', (req) => {
    recordError(label, 'requestfailed', `${req.method()} ${req.url()} ${req.failure()?.errorText || ''}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) recordError(label, `http${res.status()}`, res.url());
  });
  page.on('dialog', async (dialog) => {
    recordError(label, 'dialog', `${dialog.type()}: ${dialog.message()}`);
    try { await dialog.dismiss(); } catch { /* noop */ }
  });
}

// Page conditions are polled via waitFlag(page.evaluate(...), POLL_MS=25)
// at the call sites below (25ms poll granularity for first-frame metrics).

const previewReady = (s) => s?.preview && s.preview.readyState >= 2 && s.preview.videoWidth > 0 ? true : null;
const connected = (s) => s?.conn === 'Connected' ? true : null;
const remoteLive = (name) => (p) => p?.present && p.readyState >= 2 && p.videoWidth > 0 ? p : null;

// --- measurements ---------------------------------------------------------

async function measureLandingLoad() {
  console.log(`\n== [1/5] cold landing load N=${N.cold} (fresh context, cache disabled via CDP) ==`);
  for (let i = 1; i <= N.cold; i++) {
    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      page.setDefaultTimeout(30_000);
      attachPageLogging(page, `cold-${i}`);
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      const t0 = performance.now();
      await page.goto(`${BASE}/`, { waitUntil: 'load', timeout: 30_000 });
      const wallMs = Math.round(performance.now() - t0);
      const timing = await page.evaluate(LANDING_TIMING_PROBE);
      // Fold the document navigation entry into resources.document shape.
      timing.resources.document = {
        transferSize: timing.documentTransferSize,
        decodedBodySize: timing.documentDecodedBodySize,
      };
      const sample = { run: i, ok: true, ...timing, wallMs };
      raw.coldLanding.push(sample);
      console.log(`cold-${i}: wall=${wallMs}ms dcl=${timing.domContentLoadedMs}ms load=${timing.loadMs}ms vendorTransfer=${timing.resources.vendor?.transferSize} requests=${timing.requestCount}`);
    } catch (err) {
      raw.coldLanding.push({ run: i, ok: false, error: err.message });
      raw.failures.push({ section: 'coldLanding', run: i, error: err.message });
      console.log(`cold-${i}: FAIL ${err.message}`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }
}

async function warmToken() {
  // Unmeasured mint that also proves the token path works after (re)start.
  const res = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'PerfWarmup' }),
  });
  await res.text();
  if (res.status !== 200) throw new Error(`warmup token returned ${res.status}`);
}

async function measureTokens() {
  console.log(`\n== [2/5] token latency N=${N.token} (sequential POST /token create, warm server) ==`);
  await warmToken();
  let inBatch = 0;
  while (raw.tokenLatency.filter((s) => s.ok).length < N.token) {
    if (inBatch >= 25) {
      // server.js caps successful mints at 30/min/IP; restart our own app
      // (in-memory limiter reset) instead of measuring limiter backoff.
      console.log('token limiter batch boundary (25): restarting own app server, discarding 1 warm-up token');
      await restartApp();
      await warmToken();
      inBatch = 0;
    }
    const run = raw.tokenLatency.length + 1;
    const t0 = performance.now();
    let res;
    let text = '';
    try {
      res = await fetch(`${BASE}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Perf' }),
      });
      text = await res.text();
    } catch (err) {
      raw.tokenLatency.push({ run, ok: false, error: err.message });
      raw.failures.push({ section: 'tokenLatency', run, error: err.message });
      console.log(`token-${run}: FAIL ${err.message}`);
      break;
    }
    const ms = performance.now() - t0;
    if (res.status === 429) {
      // Should not happen with batching; restart and retry this sample uncounted.
      console.log(`token-${run}: 429 (limiter), restarting own app and retrying`);
      await restartApp();
      await warmToken();
      inBatch = 0;
      continue;
    }
    const sample = {
      run,
      ok: res.status === 200,
      status: res.status,
      ms: Math.round(ms * 100) / 100,
      responseBytes: Buffer.byteLength(text),
    };
    raw.tokenLatency.push(sample);
    inBatch += 1;
    if (!sample.ok) raw.failures.push({ section: 'tokenLatency', run, error: `status ${res.status}` });
  }
  const ok = raw.tokenLatency.filter((s) => s.ok);
  const s = statsOf(ok.map((x) => x.ms));
  console.log(`token latency: n=${s.n} median=${s.median}ms p95=${s.p95}ms min=${s.min}ms max=${s.max}ms`);
}

async function captureStatsPanel(alicePage, bobPage) {
  const capture = async (page, remoteName) => {
    await page.click('#btn-stats');
    // Sample rows until the remote row carries fps+bitrate (bitrate needs
    // the app's second 1s stats poll). RTT/jitter are reported if the
    // panel shows them on the remote row, but not waited for: in smoke
    // runs the remote (inbound) row carried no RTT while the publisher
    // row did, so waiting for remote RTT would only burn the timeout.
    let rows = [];
    const t0 = performance.now();
    while (performance.now() - t0 < 9000) {
      rows = await page.evaluate(() => [...document.querySelectorAll('#stats-list .stats-row')].map((r) => r.textContent)).catch(() => rows);
      const remoteRow = rows.find((t) => t.includes(remoteName) && !t.includes('(you)'));
      if (remoteRow && /fps/.test(remoteRow) && /kbps/.test(remoteRow)) break;
      await sleep(250);
    }
    const allRows = rows;
    const remoteRowText = allRows.find((t) => t.includes(remoteName) && !t.includes('(you)')) || null;
    await page.click('#btn-close-stats').catch(() => {});
    const parse = (txt) => {
      if (!txt) return null;
      const grab = (re) => { const m = txt.match(re); return m ? Number(m[1]) : null; };
      const resMatch = txt.match(/(\d+)×(\d+)/);
      return {
        raw: txt,
        width: resMatch ? Number(resMatch[1]) : null,
        height: resMatch ? Number(resMatch[2]) : null,
        fps: grab(/(\d+)\s*fps/),
        bitrateKbps: grab(/bitrate\s*(\d+)\s*kbps/),
        rttMs: grab(/RTT\s*(\d+)\s*ms/),
        jitterMs: grab(/jitter\s*(\d+)\s*ms/),
      };
    };
    return { remoteRow: parse(remoteRowText), allRows };
  };
  const [aliceView, bobView] = [
    await capture(alicePage, 'Bob').catch((e) => ({ remoteRow: null, allRows: [], error: e.message })),
    await capture(bobPage, 'Alice').catch((e) => ({ remoteRow: null, allRows: [], error: e.message })),
  ];
  return { aliceViewingBob: aliceView, bobViewingAlice: bobView };
}

async function joinRun(runIdx, captureStats) {
  const alice = await browser.newContext();
  let bob = null;
  let alicePage;
  let bobPage;
  const metrics = { run: runIdx, ok: false };
  try {
    await alice.grantPermissions(['camera', 'microphone'], { origin: BASE });
    alicePage = await alice.newPage();
    alicePage.setDefaultTimeout(20_000);
    attachPageLogging(alicePage, `join-${runIdx}-alice`);

    await alicePage.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await alicePage.locator('#view-landing').waitFor({ state: 'visible' });
    await alicePage.fill('#create-name', 'Alice');
    await alicePage.click('#btn-create');

    const roomWait = await waitFlag(async () => {
      const m = /^\/r\/([a-z0-9]{12})$/.exec(new URL(alicePage.url()).pathname);
      const lobbyVisible = await alicePage.locator('#view-lobby').isVisible().catch(() => false);
      return m && lobbyVisible ? m[1] : null;
    }, 10_000, 50);
    if (!roomWait.ok) throw new Error(`alice create-room never reached lobby (url=${alicePage.url()})`);
    const roomId = roomWait.value;

    // (e-alice) enable-media click -> preview readyState>=2
    let t0 = performance.now();
    await alicePage.click('#btn-enable-media');
    const aliceEnable = await waitFlag(async () => {
      const s = await alicePage.evaluate(SELF_PROBE);
      return previewReady(s) ? s : null;
    }, 15_000, POLL_MS);
    metrics.aliceEnableMediaToPreviewMs = aliceEnable.ok ? Math.round(performance.now() - t0) : null;
    metrics.alicePreview = aliceEnable.value?.preview || null;
    if (!aliceEnable.ok) throw new Error('alice lobby preview never ready');

    // (a) Alice join-click -> Connected
    t0 = performance.now();
    await alicePage.click('#btn-join-call');
    const aliceJoin = await waitFlag(async () => {
      const s = await alicePage.evaluate(SELF_PROBE);
      return connected(s) && s.callVisible ? s : null;
    }, 20_000, POLL_MS);
    metrics.aliceJoinToConnectedMs = aliceJoin.ok ? Math.round(performance.now() - t0) : null;
    if (!aliceJoin.ok) throw new Error('alice never reached Connected');

    // Bob: fresh context, invite link, lobby, enable, join.
    bob = await browser.newContext();
    await bob.grantPermissions(['camera', 'microphone'], { origin: BASE });
    bobPage = await bob.newPage();
    bobPage.setDefaultTimeout(20_000);
    attachPageLogging(bobPage, `join-${runIdx}-bob`);
    await bobPage.goto(`${BASE}/r/${roomId}`, { waitUntil: 'domcontentloaded' });
    await bobPage.locator('#view-lobby').waitFor({ state: 'visible' });
    await bobPage.fill('#lobby-name', 'Bob');

    // (e-bob) enable-media click -> preview readyState>=2
    t0 = performance.now();
    await bobPage.click('#btn-enable-media');
    const bobEnable = await waitFlag(async () => {
      const s = await bobPage.evaluate(SELF_PROBE);
      return previewReady(s) ? s : null;
    }, 15_000, POLL_MS);
    metrics.bobEnableMediaToPreviewMs = bobEnable.ok ? Math.round(performance.now() - t0) : null;
    if (!bobEnable.ok) throw new Error('bob lobby preview never ready');

    // (b)(c)(d) from Bob's join click, polled concurrently (25ms) so no
    // metric is penalized by sequential polling of the others.
    const bobJoinAt = performance.now();
    await bobPage.click('#btn-join-call');
    const found = { bobConnected: null, aliceSeesBob: null, bobSeesAlice: null };
    const deadline = bobJoinAt + 20_000;
    while (performance.now() < deadline && !(found.bobConnected !== null && found.aliceSeesBob !== null && found.bobSeesAlice !== null)) {
      const now = performance.now();
      if (found.bobConnected === null) {
        const s = await bobPage.evaluate(SELF_PROBE).catch(() => null);
        if (connected(s) && s.callVisible) found.bobConnected = Math.round(now - bobJoinAt);
      }
      if (found.aliceSeesBob === null) {
        const p = await alicePage.evaluate(REMOTE_PROBE, 'Bob').catch(() => null);
        if (remoteLive('Bob')(p)) found.aliceSeesBob = Math.round(now - bobJoinAt);
      }
      if (found.bobSeesAlice === null) {
        const p = await bobPage.evaluate(REMOTE_PROBE, 'Alice').catch(() => null);
        if (remoteLive('Alice')(p)) found.bobSeesAlice = Math.round(now - bobJoinAt);
      }
      await sleep(POLL_MS);
    }
    metrics.bobJoinToConnectedMs = found.bobConnected;
    metrics.bobJoinToAliceSeesBobMs = found.aliceSeesBob; // (c)
    metrics.bobJoinToBobSeesAliceMs = found.bobSeesAlice; // (d)
    if (found.bobConnected === null) throw new Error('bob never reached Connected');
    if (found.aliceSeesBob === null) throw new Error('alice never saw Bob first frame');
    if (found.bobSeesAlice === null) throw new Error('bob never saw Alice first frame');

    metrics.ok = true;
    if (captureStats) {
      metrics.steadyState = await captureStatsPanel(alicePage, bobPage);
    }
    return metrics;
  } catch (err) {
    // Preserve partial measurements (e.g. Alice connected before Bob
    // failed): per-metric stats below use non-null samples independently.
    err.metrics = metrics;
    throw err;
  } finally {
    if (bobPage) await bob.close().catch(() => {});
    else if (bob) await bob.close().catch(() => {});
    await alice.close().catch(() => {});
  }
}

async function measureJoins() {
  console.log(`\n== [3/5+4/5] join->first-frame N=${N.join} paired runs + steady state on last run ==`);
  await restartApp(); // fresh in-memory token limiter for the join section
  await warmToken();
  // 3 mints/pair (see header): Alice create (discarded by app.js) +
  // Alice join + Bob join. Counted conservatively even on failed runs.
  const TOKENS_PER_PAIR = 3;
  let tokensThisApp = 1;
  let lastGoodStats = null;
  for (let i = 1; i <= N.join; i++) {
    if (tokensThisApp + TOKENS_PER_PAIR > 27) {
      console.log(`join-${i}: token limiter approaching cap (${tokensThisApp} mints), restarting own app`);
      await restartApp();
      await warmToken();
      tokensThisApp = 1;
    }
    const isLast = i === N.join;
    try {
      const m = await joinRun(i, isLast);
      raw.joinRuns.push(m);
      tokensThisApp += TOKENS_PER_PAIR;
      if (m.steadyState) lastGoodStats = m.steadyState;
      console.log(`join-${i}: aliceConn=${m.aliceJoinToConnectedMs}ms bobConn=${m.bobJoinToConnectedMs}ms aliceSeesBob=${m.bobJoinToAliceSeesBobMs}ms bobSeesAlice=${m.bobJoinToBobSeesAliceMs}ms enableAlice=${m.aliceEnableMediaToPreviewMs}ms enableBob=${m.bobEnableMediaToPreviewMs}ms preview=${m.alicePreview?.videoWidth}x${m.alicePreview?.videoHeight}`);
    } catch (err) {
      const m = err.metrics || { run: i };
      m.ok = false;
      m.error = err.message;
      raw.joinRuns.push(m);
      raw.failures.push({ section: 'joinFirstFrame', run: i, error: err.message });
      tokensThisApp += TOKENS_PER_PAIR; // conservative: some mints may have happened
      console.log(`join-${i}: FAIL ${err.message}`);
    }
  }
  if (lastGoodStats) {
    raw.steadyState = lastGoodStats;
  } else if (raw.joinRuns.some((r) => r.ok)) {
    // Last run failed before stats capture: one labelled stats-only pair.
    console.log('steady-state: last measured run produced no stats; running one stats-only pair');
    try {
      await restartApp();
      await warmToken();
      const m = await joinRun(N.join + 100, true);
      if (m.steadyState) raw.steadyState = m.steadyState;
      raw.joinRuns.push({ ...m, statsOnlyExtra: true });
    } catch (err) {
      raw.steadyState = { error: `stats-only extra pair failed: ${err.message}` };
    }
  } else {
    raw.steadyState = { error: 'no successful join run; steady state unavailable' };
  }
}

async function measureRepeatVisit() {
  console.log(`\n== [5/5] repeat-visit landing N=${N.repeat} reloads, same context, cache enabled ==`);
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(30_000);
    attachPageLogging(page, 'repeat-visit');
    await page.goto(`${BASE}/`, { waitUntil: 'load', timeout: 30_000 }); // prime (uncounted)
    for (let i = 1; i <= N.repeat; i++) {
      try {
        const t0 = performance.now();
        await page.reload({ waitUntil: 'load', timeout: 30_000 });
        const wallMs = Math.round(performance.now() - t0);
        const timing = await page.evaluate(LANDING_TIMING_PROBE);
        timing.resources.document = {
          transferSize: timing.documentTransferSize,
          decodedBodySize: timing.documentDecodedBodySize,
        };
        const sample = { run: i, ok: true, ...timing, wallMs };
        raw.repeatVisit.push(sample);
        console.log(`repeat-${i}: wall=${wallMs}ms load=${timing.loadMs}ms vendorTransfer=${timing.resources.vendor?.transferSize} vendorDecoded=${timing.resources.vendor?.decodedBodySize}`);
      } catch (err) {
        raw.repeatVisit.push({ run: i, ok: false, error: err.message });
        raw.failures.push({ section: 'repeatVisit', run: i, error: err.message });
        console.log(`repeat-${i}: FAIL ${err.message}`);
      }
    }
  } finally {
    await ctx.close().catch(() => {});
  }
}

// --- summary --------------------------------------------------------------

function buildSummary() {
  const coldOk = raw.coldLanding.filter((s) => s.ok);
  const tokenOk = raw.tokenLatency.filter((s) => s.ok);
  const joinOk = raw.joinRuns.filter((s) => s.ok && !s.statsOnlyExtra);
  // Per-metric samples include partial measurements from failed runs
  // (statsOf drops nulls), e.g. Alice-connect from a run Bob later failed.
  const joinSamples = raw.joinRuns.filter((s) => !s.statsOnlyExtra);
  const repeatOk = raw.repeatVisit.filter((s) => s.ok);
  const byKind = {};
  for (const e of errors) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  const resourceSummary = (samples) => ({
    document: {
      transferSize: resourceStats(samples, 'document', 'transferSize'),
      decodedBodySize: resourceStats(samples, 'document', 'decodedBodySize'),
    },
    appJs: {
      transferSize: resourceStats(samples, 'appJs', 'transferSize'),
      decodedBodySize: resourceStats(samples, 'appJs', 'decodedBodySize'),
      durationMs: resourceStats(samples, 'appJs', 'durationMs'),
    },
    stylesCss: {
      transferSize: resourceStats(samples, 'stylesCss', 'transferSize'),
      decodedBodySize: resourceStats(samples, 'stylesCss', 'decodedBodySize'),
      durationMs: resourceStats(samples, 'stylesCss', 'durationMs'),
    },
    vendor: {
      transferSize: resourceStats(samples, 'vendor', 'transferSize'),
      decodedBodySize: resourceStats(samples, 'vendor', 'decodedBodySize'),
      durationMs: resourceStats(samples, 'vendor', 'durationMs'),
    },
  });
  return {
    coldLanding: {
      domContentLoadedMs: pickStats(coldOk, 'domContentLoadedMs'),
      loadMs: pickStats(coldOk, 'loadMs'),
      wallMs: pickStats(coldOk, 'wallMs'),
      requestCount: pickStats(coldOk, 'requestCount'),
      resources: resourceSummary(coldOk),
    },
    tokenLatency: {
      latencyMs: pickStats(tokenOk, 'ms'),
      responseBytes: pickStats(tokenOk, 'responseBytes'),
      statuses: tokenOk.reduce((acc, s) => { acc[s.status] = (acc[s.status] || 0) + 1; return acc; }, {}),
    },
    joinFirstFrame: {
      aliceJoinToConnectedMs: pickStats(joinSamples, 'aliceJoinToConnectedMs'),
      bobJoinToConnectedMs: pickStats(joinSamples, 'bobJoinToConnectedMs'),
      bobJoinToAliceSeesBobFirstFrameMs: pickStats(joinSamples, 'bobJoinToAliceSeesBobMs'),
      bobJoinToBobSeesAliceFirstFrameMs: pickStats(joinSamples, 'bobJoinToBobSeesAliceMs'),
      aliceEnableMediaToPreviewMs: pickStats(joinSamples, 'aliceEnableMediaToPreviewMs'),
      bobEnableMediaToPreviewMs: pickStats(joinSamples, 'bobEnableMediaToPreviewMs'),
      attempted: N.join,
      succeeded: joinOk.length,
    },
    repeatVisit: {
      domContentLoadedMs: pickStats(repeatOk, 'domContentLoadedMs'),
      loadMs: pickStats(repeatOk, 'loadMs'),
      wallMs: pickStats(repeatOk, 'wallMs'),
      requestCount: pickStats(repeatOk, 'requestCount'),
      vendorTransferSize: resourceStats(repeatOk, 'vendor', 'transferSize'),
      vendorDecodedBodySize: resourceStats(repeatOk, 'vendor', 'decodedBodySize'),
    },
    steadyState: raw.steadyState,
    consoleAndPageErrors: { total: errors.length, byKind },
    failures: raw.failures,
    counts: {
      cold: { attempted: N.cold, succeeded: coldOk.length },
      token: { attempted: N.token, succeeded: tokenOk.length },
      join: { attempted: N.join, succeeded: joinOk.length },
      repeat: { attempted: N.repeat, succeeded: repeatOk.length },
    },
  };
}

function fmtRow(label, s) {
  if (!s || s.n === 0) return `  ${label}: (no samples)`;
  return `  ${label}: n=${s.n} median=${s.median} p95=${s.p95} min=${s.min} max=${s.max}`;
}

function printSummary(exitCode) {
  if (printed) return;
  printed = true;
  const summary = buildSummary();
  const elapsedSec = Math.round((performance.now() - startedMono) / 1000);
  const resultsDoc = {
    meta: {
      startedAt,
      elapsedSec,
      rig: 'this devbox, loopback, headless system Chrome, fake media (640x480 nominal)',
      chrome: CHROME,
      base: BASE,
      livekitPorts: '7883/7884/7885',
      appRestartsForTokenLimiter: appRestarts,
      requestedN: N,
      node: process.version,
      gitHead: (() => {
        try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
        catch { return null; }
      })(),
      cleanupPorts: raw.cleanupPorts || null,
    },
    summary,
    raw,
    errors,
  };
  try { writeFileSync(RESULTS_PATH, JSON.stringify(resultsDoc, null, 2)); } catch (e) {
    console.log(`WARN could not write ${RESULTS_PATH}: ${e.message}`);
  }
  console.log('\n=== PERF SUMMARY (median / p95 / min / max) ===');
  console.log(`rig: loopback devbox, headless Chrome fake media -- absolute numbers are NOT WAN-representative`);
  console.log(`elapsed=${elapsedSec}s appRestarts(tokenLimiter)=${appRestarts} results=${RESULTS_PATH}`);
  console.log('[1] cold landing (cache disabled, fresh context):');
  console.log(fmtRow('DOMContentLoaded ms', summary.coldLanding.domContentLoadedMs));
  console.log(fmtRow('load ms', summary.coldLanding.loadMs));
  console.log(fmtRow('wall goto->load ms', summary.coldLanding.wallMs));
  console.log(fmtRow('request count', summary.coldLanding.requestCount));
  for (const r of ['document', 'appJs', 'stylesCss', 'vendor']) {
    console.log(fmtRow(`${r} transferSize B`, summary.coldLanding.resources[r].transferSize));
    console.log(fmtRow(`${r} decodedBodySize B`, summary.coldLanding.resources[r].decodedBodySize));
  }
  console.log('[2] token latency (POST /token create):');
  console.log(fmtRow('latency ms', summary.tokenLatency.latencyMs));
  console.log(fmtRow('response bytes', summary.tokenLatency.responseBytes));
  console.log(`  statuses: ${JSON.stringify(summary.tokenLatency.statuses)}`);
  console.log('[3] join -> first frame (paired runs):');
  console.log(fmtRow('alice join->Connected ms', summary.joinFirstFrame.aliceJoinToConnectedMs));
  console.log(fmtRow('bob join->Connected ms', summary.joinFirstFrame.bobJoinToConnectedMs));
  console.log(fmtRow('bob join->alice sees bob frame ms', summary.joinFirstFrame.bobJoinToAliceSeesBobFirstFrameMs));
  console.log(fmtRow('bob join->bob sees alice frame ms', summary.joinFirstFrame.bobJoinToBobSeesAliceFirstFrameMs));
  console.log(fmtRow('alice enable-media->preview ms', summary.joinFirstFrame.aliceEnableMediaToPreviewMs));
  console.log(fmtRow('bob enable-media->preview ms', summary.joinFirstFrame.bobEnableMediaToPreviewMs));
  console.log(`  runs succeeded: ${summary.joinFirstFrame.succeeded}/${summary.joinFirstFrame.attempted}`);
  console.log('[4] steady state (last run, stats panel remote rows):');
  console.log(`  ${JSON.stringify(summary.steadyState)}`);
  console.log('[5] repeat-visit landing (same context reload):');
  console.log(fmtRow('DOMContentLoaded ms', summary.repeatVisit.domContentLoadedMs));
  console.log(fmtRow('load ms', summary.repeatVisit.loadMs));
  console.log(fmtRow('wall reload->load ms', summary.repeatVisit.wallMs));
  console.log(fmtRow('vendor transferSize B', summary.repeatVisit.vendorTransferSize));
  console.log(fmtRow('vendor decodedBodySize B', summary.repeatVisit.vendorDecodedBodySize));
  console.log(`errors: total=${summary.consoleAndPageErrors.total} byKind=${JSON.stringify(summary.consoleAndPageErrors.byKind)}`);
  console.log(`cleanup ports (own): ${JSON.stringify(raw.cleanupPorts || null)}`);
  console.log('===PERF_JSON===');
  console.log(JSON.stringify(summary, null, 2));
  console.log('OVERALL:', exitCode === 0 ? 'PASS (baseline collected)' : `FAIL (exit ${exitCode}; see failures in JSON)`);
  process.exit(exitCode);
}

// --- watchdog ---------------------------------------------------------------

const watchdog = setTimeout(async () => {
  console.error(`WATCHDOG: exceeded ${WATCHDOG_MS / 1000}s, tearing down tracked processes only`);
  raw.failures.push({ section: 'watchdog', run: 0, error: `exceeded ${WATCHDOG_MS / 1000}s` });
  await cleanup();
  raw.cleanupPorts = await checkOwnPortsFree().catch(() => null);
  printSummary(2);
}, WATCHDOG_MS);

async function checkOwnPortsFree() {
  const checks = [];
  for (const p of [...LK_TCP_PORTS, APP_PORT]) checks.push({ port: p, free: !(await tcpOpen(p, 300)) });
  checks.push({ port: LK_UDP_PORT, udpFree: await udpBindable(LK_UDP_PORT) });
  return { ok: checks.every((c) => (c.free ?? c.udpFree)), checks };
}

// --- main -------------------------------------------------------------------

async function main() {
  console.log(`LoopCall perf baseline: base=${BASE} livekit=7883/7884/7885 chrome=${CHROME}`);
  console.log(`N: cold=${N.cold} token=${N.token} join=${N.join} repeat=${N.repeat}`);

  const preBusy = [];
  for (const p of [...LK_TCP_PORTS, APP_PORT]) if (await tcpOpen(p)) preBusy.push(`tcp:${p}`);
  if (await udpBindable(LK_UDP_PORT) === false) preBusy.push(`udp:${LK_UDP_PORT}`);
  if (preBusy.length) throw new Error(`own ports already busy: ${preBusy.join(', ')} (refusing to touch foreign processes)`);
  console.log('preflight: own ports 3002/7883/7884/7885 free (demo ports untouched)');

  await startLiveKit();
  await startApp();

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
  console.log(`browser launched version=${browser.version()}`);

  await measureLandingLoad();
  await measureTokens();
  await measureJoins();
  await measureRepeatVisit();
}

let exitCode = 0;
try {
  await main();
} catch (err) {
  console.error(`HARNESS ERROR: ${err.message}`);
  raw.failures.push({ section: 'harness', run: 0, error: err.message });
  for (const lbl of ['livekit', 'app']) {
    const tail = children[lbl]?._tail || [];
    if (tail.length) {
      console.log(`--- ${lbl} log tail ---`);
      tail.slice(-25).forEach((l) => console.log(`[${lbl}] ${l}`));
    }
  }
  exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await cleanup();
  raw.cleanupPorts = await checkOwnPortsFree().catch((e) => ({ ok: false, error: e.message }));
  if (!raw.cleanupPorts?.ok) {
    console.error(`CLEANUP WARNING: own ports not all free: ${JSON.stringify(raw.cleanupPorts)}`);
    if (exitCode === 0) exitCode = 1;
  } else {
    console.log('cleanup: own ports 3002/7883/7884 (+udp 7885) free; killed tracked PIDs only');
  }
  // Baseline pass bar: every section produced usable samples and a
  // majority of join pairs succeeded; individual failed runs are
  // recorded in the JSON rather than discarding the whole baseline.
  if (exitCode === 0) {
    const s = buildSummary();
    const usable =
      s.counts.cold.succeeded >= 1 &&
      s.counts.token.succeeded >= 1 &&
      s.counts.join.succeeded >= Math.ceil(N.join / 2) &&
      s.counts.repeat.succeeded >= 1 &&
      raw.cleanupPorts?.ok;
    if (!usable) exitCode = 1;
  }
  printSummary(exitCode);
}
