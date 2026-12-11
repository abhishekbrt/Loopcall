'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');

const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOM_ID_RE = /^[a-z0-9]{12}$/;
const PIN_RE = /^[0-9]{4,8}$/;
const MAX_BODY_BYTES = 16 * 1024; // 16 KB cap on POST /token bodies (PROTOCOL v0.2)

// Room registry / token TTL: exactly 2 hours from mint (PROTOCOL v0.2:
// PIN expiry "<= token TTL window"; token TTL is 2h). Expired rooms are
// pruned lazily on token requests.
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const TOKEN_TTL = '2h';
const MAX_PARTICIPANTS = 8;

// Failed-join limiter (cross-reconnect, in-memory per PROTOCOL v0.2):
// per-IP 10 failed attempts / 5 min, per-room 20 failed attempts / hour.
// Only failed join attempts count (unknown room, bad PIN, bad format).
const FAILED_IP_LIMIT = 10;
const FAILED_IP_WINDOW_MS = 5 * 60 * 1000;
const FAILED_ROOM_LIMIT = 20;
const FAILED_ROOM_WINDOW_MS = 60 * 60 * 1000;
// Successful token issuance limiter: per-IP 30 / min.
const SUCCESS_IP_LIMIT = 30;
const SUCCESS_IP_WINDOW_MS = 60 * 1000;

const GENERIC_403 = { error: 'room not found or PIN wrong' };
const TOO_MANY = { error: 'too many attempts, try again later' };
const BAD_REQUEST = { error: 'bad request' };
const SERVICE_UNAVAILABLE = { error: 'service unavailable' };

// roomId -> { salt: string|null, hash: string|null, expiresAt: number }
const rooms = new Map();
// key -> number[] timestamps (ms) inside the current window
const failedByIP = new Map();
const failedByRoom = new Map();
const successesByIP = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function setSecurityHeaders(res) {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self)');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendJson(res, status, obj, isHead) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(isHead ? undefined : body);
}

function sendNotFound(res, isHead) {
  const body = 'not found\n';
  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(isHead ? undefined : body);
}

function getLiveKitConfig() {
  const url = process.env.LIVEKIT_URL || 'ws://localhost:7880';
  const key = process.env.LIVEKIT_API_KEY || '';
  const secret = process.env.LIVEKIT_API_SECRET || '';
  if ((key && !secret) || (!key && secret)) {
    throw new Error('LIVEKIT_API_KEY and LIVEKIT_API_SECRET must be set together');
  }
  if (!key && !secret) {
    // Dev placeholder credentials are loopback-only; a partial or
    // non-loopback configuration must fail closed, never silently
    // fall back to devkey/secret against a remote LiveKit.
    let hostname = '';
    try {
      hostname = new URL(url).hostname;
    } catch {
      hostname = '';
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
      throw new Error('LIVEKIT_API_KEY/SECRET required for non-loopback LIVEKIT_URL');
    }
    return { url, key: 'devkey', secret: 'secret' };
  }
  return { url, key, secret };
}

// RoomServiceClient expects an http(s) host; LiveKit URLs are ws(s)://.
function liveKitHttpHost(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return String(url).replace(/^ws:\/\//, 'http://').replace(/^wss:\/\//, 'https://');
  }
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'Guest';
  // Strip control chars and Unicode bidi / zero-width / format chars:
  // U+0000-U+001F, U+007F-U+009F (controls), U+061C, U+180E,
  // U+200B-U+200F, U+202A-U+202E, U+2060-U+206F, U+FEFF.
  const stripped = name.replace(/[\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '');
  const trimmed = stripped.trim();
  if (!trimmed) return 'Guest';
  // Slice to 24 code points so surrogate pairs are never split.
  const sliced = [...trimmed].slice(0, 24).join('').trim();
  return sliced || 'Guest';
}

function mintRoomId() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i += 1) {
    id += alphabet[crypto.randomInt(alphabet.length)];
  }
  return id;
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pin, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPin(pin, saltHex, hashHex) {
  if (typeof pin !== 'string' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(pin, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function pruneRooms(now) {
  for (const [roomId, entry] of rooms) {
    if (entry.expiresAt <= now) rooms.delete(roomId);
  }
}

// Return timestamps for `key` still inside `windowMs`, pruning lazily.
function windowed(map, key, windowMs, now) {
  const arr = map.get(key);
  if (!arr) return [];
  const cutoff = now - windowMs;
  const kept = arr.filter((t) => t > cutoff);
  if (kept.length === 0) map.delete(key);
  else map.set(key, kept);
  return kept;
}

function isFailedLimited(ip, roomKey, now) {
  if (windowed(failedByIP, ip, FAILED_IP_WINDOW_MS, now).length >= FAILED_IP_LIMIT) return true;
  if (roomKey && windowed(failedByRoom, roomKey, FAILED_ROOM_WINDOW_MS, now).length >= FAILED_ROOM_LIMIT) return true;
  return false;
}

function recordFailure(ip, roomKey, now) {
  const ipArr = windowed(failedByIP, ip, FAILED_IP_WINDOW_MS, now);
  ipArr.push(now);
  failedByIP.set(ip, ipArr);
  if (roomKey) {
    const roomArr = windowed(failedByRoom, roomKey, FAILED_ROOM_WINDOW_MS, now);
    roomArr.push(now);
    failedByRoom.set(roomKey, roomArr);
  }
}

function isSuccessLimited(ip, now) {
  return windowed(successesByIP, ip, SUCCESS_IP_WINDOW_MS, now).length >= SUCCESS_IP_LIMIT;
}

function recordSuccess(ip, now) {
  const arr = windowed(successesByIP, ip, SUCCESS_IP_WINDOW_MS, now);
  arr.push(now);
  successesByIP.set(ip, arr);
}

async function mintToken({ roomId, name, config }) {
  const identity = `${name}-${crypto.randomBytes(2).toString('hex')}`; // 4 random hex chars
  const token = new AccessToken(config.key, config.secret, {
    identity,
    name,
    ttl: TOKEN_TTL,
  });
  token.addGrant({
    roomJoin: true,
    room: roomId,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    canUpdateOwnMetadata: true,
  });
  const jwt = await token.toJwt();
  return { token: jwt, identity };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        oversized = true;
        chunks.length = 0; // discard; keep draining so the client can finish
        return;
      }
      if (!oversized) chunks.push(chunk);
    });
    req.on('end', () => resolve({ oversized, buffer: Buffer.concat(chunks) }));
    req.on('error', reject);
  });
}

function serveFile(res, filePath, isHead) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      sendNotFound(res, isHead);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    res.setHeader('Content-Length', stats.size);
    if (isHead) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) sendNotFound(res, isHead);
      else res.destroy();
    });
    stream.pipe(res);
  });
}

function serveIndex(res, isHead) {
  serveFile(res, path.join(PUBLIC_DIR, 'index.html'), isHead);
}

// Resolve a decoded URL path inside PUBLIC_DIR; null on traversal.
function resolveStaticPath(decodedPathname) {
  if (decodedPathname.includes('\0')) return null;
  const resolved = path.resolve(PUBLIC_DIR, `.${decodedPathname}`);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) return null;
  return resolved;
}

async function handleToken(req, res, ip) {
  let parsed;
  try {
    const { oversized, buffer } = await readBody(req);
    if (oversized) {
      sendJson(res, 400, BAD_REQUEST, false);
      return;
    }
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch {
    sendJson(res, 400, BAD_REQUEST, false);
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    sendJson(res, 400, BAD_REQUEST, false);
    return;
  }

  const name = sanitizeName(parsed.name);
  const now = Date.now();
  pruneRooms(now);

  // Create: no (non-empty) roomId supplied.
  const hasRoomId = parsed.roomId !== undefined && parsed.roomId !== null && parsed.roomId !== '';
  if (!hasRoomId) {
    // PIN is optional; an absent/empty pin means a PIN-less room. A
    // non-empty pin must be a 4-8 digit string, else generic 400 (wrong
    // types are rejected rather than silently creating an unprotected
    // room the user believes is PIN-protected).
    let pin = null;
    if (parsed.pin !== undefined && parsed.pin !== null && parsed.pin !== '') {
      if (typeof parsed.pin !== 'string' || !PIN_RE.test(parsed.pin)) {
        sendJson(res, 400, BAD_REQUEST, false);
        return;
      }
      pin = parsed.pin;
    }
    if (isSuccessLimited(ip, Date.now())) {
      sendJson(res, 429, TOO_MANY, false);
      return;
    }
    let roomId = mintRoomId();
    while (rooms.has(roomId)) roomId = mintRoomId();
    const entry = { salt: null, hash: null, expiresAt: now + ROOM_TTL_MS };
    if (pin) {
      const hashed = hashPin(pin);
      entry.salt = hashed.salt;
      entry.hash = hashed.hash;
    }
    rooms.set(roomId, entry);
    const config = getLiveKitConfig();
    let minted;
    try {
      minted = await mintToken({ roomId, name, config });
    } catch (err) {
      rooms.delete(roomId);
      console.error('token mint failed:', (err && (err.name || err.code)) || 'error');
      sendJson(res, 500, { error: 'internal error' }, false);
      return;
    }
    recordSuccess(ip, Date.now());
    sendJson(res, 200, { roomId, url: config.url, token: minted.token, identity: minted.identity }, false);
    return;
  }

  // Join: roomId supplied. Failed-limiter pre-check (10th failure still
  // gets the generic 403; the next attempt is 429).
  const roomKey = typeof parsed.roomId === 'string' ? parsed.roomId : null;
  if (isFailedLimited(ip, roomKey, Date.now())) {
    sendJson(res, 429, TOO_MANY, false);
    return;
  }
  if (typeof parsed.roomId !== 'string' || !ROOM_ID_RE.test(parsed.roomId)) {
    recordFailure(ip, roomKey, Date.now());
    sendJson(res, 403, GENERIC_403, false);
    return;
  }
  const roomId = parsed.roomId;
  const entry = rooms.get(roomId);
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) rooms.delete(roomId);
    recordFailure(ip, roomId, Date.now());
    sendJson(res, 403, GENERIC_403, false);
    return;
  }
  if (entry.hash && !verifyPin(parsed.pin, entry.salt, entry.hash)) {
    recordFailure(ip, roomId, Date.now());
    sendJson(res, 403, GENERIC_403, false);
    return;
  }

  // Peer cap (join only): refuse at >= 8 participants. If LiveKit is
  // unreachable during this check, do not mint.
  const config = getLiveKitConfig();
  let participants;
  try {
    const service = new RoomServiceClient(liveKitHttpHost(config.url), config.key, config.secret);
    participants = await service.listParticipants(roomId);
  } catch (err) {
    console.error('livekit listParticipants failed:', (err && (err.name || err.code)) || 'error');
    sendJson(res, 502, SERVICE_UNAVAILABLE, false);
    return;
  }
  if (!Array.isArray(participants)) {
    sendJson(res, 502, SERVICE_UNAVAILABLE, false);
    return;
  }
  if (participants.length >= MAX_PARTICIPANTS) {
    sendJson(res, 403, GENERIC_403, false);
    return;
  }

  if (isSuccessLimited(ip, Date.now())) {
    sendJson(res, 429, TOO_MANY, false);
    return;
  }
  let minted;
  try {
    minted = await mintToken({ roomId, name, config });
  } catch (err) {
    console.error('token mint failed:', (err && (err.name || err.code)) || 'error');
    sendJson(res, 500, { error: 'internal error' }, false);
    return;
  }
  recordSuccess(ip, Date.now());
  sendJson(res, 200, { roomId, url: config.url, token: minted.token, identity: minted.identity }, false);
}

const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);
  const isHead = req.method === 'HEAD';
  try {
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      sendNotFound(res, isHead);
      return;
    }
    const ip = (req.socket && req.socket.remoteAddress) || 'unknown';

    if ((req.method === 'GET' || isHead) && pathname === '/health') {
      sendJson(res, 200, { ok: true }, isHead);
      return;
    }

    if (req.method === 'GET' || isHead) {
      if (pathname === '/') {
        serveIndex(res, isHead);
        return;
      }
      if (pathname.startsWith('/r/')) {
        const roomId = pathname.slice('/r/'.length);
        if (ROOM_ID_RE.test(roomId)) serveIndex(res, isHead);
        else sendNotFound(res, isHead);
        return;
      }
      let decoded;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        sendNotFound(res, isHead);
        return;
      }
      const resolved = resolveStaticPath(decoded);
      if (!resolved || resolved === PUBLIC_DIR) {
        sendNotFound(res, isHead);
        return;
      }
      serveFile(res, resolved, isHead);
      return;
    }

    if (req.method === 'POST' && pathname === '/token') {
      await handleToken(req, res, ip);
      return;
    }

    req.resume(); // drain any body on unmatched routes
    sendNotFound(res, isHead);
  } catch (err) {
    console.error('request failed:', (err && (err.name || err.code)) || 'error');
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' }, isHead);
    else res.destroy();
  }
});

module.exports = { server };

if (require.main === module) {
  try {
    getLiveKitConfig();
  } catch (err) {
    console.error(err && err.message ? err.message : 'invalid LiveKit configuration');
    process.exit(1);
  }
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const listenPort = Number.isFinite(port) && port >= 0 ? port : 3000;
  server.listen(listenPort, '0.0.0.0', () => {
    console.log(`LoopCall listening on port ${listenPort}`);
  });
}
