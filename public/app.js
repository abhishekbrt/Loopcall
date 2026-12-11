// LoopCall Stage-2 client MVP.
// SPA: `/` landing, `/r/:roomId` lobby + call. Media via vendored livekit-client.
// Name/PIN live in JS memory only (never localStorage); reloaded pages re-ask in the lobby.
// All user-controlled strings are rendered with textContent only.
//
// The vendored LiveKit bundle (~1.5 MB) is deliberately NOT imported at
// landing load: it is dynamically imported on user intent (landing/lobby
// button focus or pointerdown, and unconditionally started when camera/mic
// preview is enabled) so a cold landing page fetches zero vendor bytes.

const ROOM_ID_RE = /^[a-z0-9]{12}$/;
const DATA_TOPIC = 'loopcall';
const CHAT_MAX_CHARS = 500;
const ALLOWED_REACTIONS = ['👍', '❤️', '😂', '🎉', '👏', '🔥'];
const ALLOWED_REACTION_SET = new Set(ALLOWED_REACTIONS);
const localReactionOwner = { reactionEl: null, reactionTimer: null };

const state = {
  name: '',
  pin: '',
  roomId: '',
  lk: null, // loaded LiveKit module namespace (see loadLiveKit); null until intent/join
  createdToken: null, // memory-only {roomId,url,token,name,pin} from landing Create, reused at lobby Join
  audioOnly: false,
  previewStream: null,
  room: null,
  tiles: new Map(),
  shareTiles: new Map(),
  joining: false,
  leaving: false,
  chatOpen: false,
  unreadChat: 0,
  handRaised: false,
  handByIdentity: new Map(),
  sharing: false,
  statsOpen: false,
  statsTimer: null,
  statsInflight: false,
  statsPrev: new Map(),
  statsRows: new Map(),
};

// ---- lazy LiveKit loader (cached promise; cleared on failure for retry) ----
let lkPromise = null;
function loadLiveKit() {
  if (state.lk) return Promise.resolve(state.lk);
  if (!lkPromise) {
    lkPromise = import('/vendor/livekit-client.esm.mjs')
      .then((mod) => { state.lk = mod; return mod; })
      .catch((err) => { lkPromise = null; state.lk = null; throw err; });
  }
  return lkPromise;
}
function preloadLiveKit() {
  void loadLiveKit().catch(() => { /* join flow surfaces/retry-imports failures */ });
}

const $ = (sel) => document.querySelector(sel);
const els = {
  live: $('#status-live'),
  skipLink: $('#skip-link'),
  landing: $('#view-landing'),
  landingHeading: $('#landing-heading'),
  invalid: $('#view-invalid'),
  invalidHeading: $('#invalid-heading'),
  invalidMessage: $('#invalid-message'),
  lobby: $('#view-lobby'),
  lobbyHeading: $('#lobby-heading'),
  lobbyRoomCode: $('#lobby-room-code'),
  lobbyName: $('#lobby-name'),
  lobbyPin: $('#lobby-pin'),
  lobbyPreview: $('#lobby-preview'),
  lobbyPreviewWrap: $('.preview-wrap'),
  lobbyPreviewEmpty: $('#lobby-preview-empty'),
  lobbyMediaError: $('#lobby-media-error'),
  lobbyJoinError: $('#lobby-join-error'),
  lobbyNoMediaDevices: $('#lobby-no-media-devices'),
  micOnlyRow: $('#lobby-mic-only-row'),
  audioOnly: $('#lobby-audio-only'),
  enableMediaBtn: $('#btn-enable-media'),
  createName: $('#create-name'),
  createPin: $('#create-pin'),
  createError: $('#create-error'),
  createBtn: $('#btn-create'),
  joinName: $('#join-name'),
  joinCode: $('#join-code'),
  joinPin: $('#join-pin'),
  joinError: $('#join-error'),
  call: $('#view-call'),
  callHeading: $('#call-heading'),
  callRoomCode: $('#call-room-code'),
  callHeadingCode: $('#call-heading-code'),
  connStatusText: $('#conn-status-text'),
  connDot: $('#conn-dot'),
  callBanner: $('#call-banner'),
  videoGrid: $('#video-grid'),
  localPreview: $('#local-preview'),
  localAvatar: $('#local-avatar'),
  btnMic: $('#btn-mic'),
  btnCamera: $('#btn-camera'),
  btnLeave: $('#btn-leave'),
  btnShare: $('#btn-share'),
  btnChat: $('#btn-chat'),
  btnReact: $('#btn-react'),
  btnHand: $('#btn-hand'),
  btnStats: $('#btn-stats'),
  chatPanel: $('#chat-panel'),
  chatMessages: $('#chat-messages'),
  chatInput: $('#chat-input'),
  formChat: $('#form-chat'),
  btnCloseChat: $('#btn-close-chat'),
  chatUnread: $('#chat-unread'),
  reactionPopover: $('#reaction-popover'),
  statsPanel: $('#stats-panel'),
  statsList: $('#stats-list'),
  btnCloseStats: $('#btn-close-stats'),
  sharePill: $('#share-pill'),
  btnStopShare: $('#btn-stop-share'),
  localHandBadge: $('#local-hand-badge'),
  effectsPanel: $('#effects-panel'),
  effectsDock: $('#effects-dock'),
  effectsLobbySlot: $('#effects-lobby-slot'),
  fxFilter: $('#fx-filter'),
  fxBg: $('#fx-bg'),
  fxKey: $('#fx-key'),
  fxBgColor: $('#fx-bgcolor'),
  fxSample: $('#fx-sample'),
  fxStatus: $('#fx-status'),
  btnEffects: $('#btn-effects'),
  fxSource: $('#fx-source'),
};

// Default lobby empty-preview copy (restored whenever there is no audio-only preview).
const PREVIEW_EMPTY_DEFAULT = els.lobbyPreviewEmpty ? els.lobbyPreviewEmpty.textContent : '';

// ---- aria-live announcements (polite, throttled/coalesced) ----
let lastAnnounceAt = 0;
let announceTimer = null;
let pendingAnnounce = null;
function announceNow(msg) {
  els.live.textContent = '';
  setTimeout(() => { els.live.textContent = msg; }, 30);
  lastAnnounceAt = Date.now();
}
function announce(msg) {
  const now = Date.now();
  const elapsed = now - lastAnnounceAt;
  if (elapsed >= 900) {
    announceNow(msg);
    return;
  }
  pendingAnnounce = msg;
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    if (pendingAnnounce) {
      const m = pendingAnnounce;
      pendingAnnounce = null;
      announceNow(m);
    }
  }, 900 - elapsed);
}

// ---- small helpers ----
function showView(name) {
  els.landing.hidden = name !== 'landing';
  els.invalid.hidden = name !== 'invalid';
  els.lobby.hidden = name !== 'lobby';
  els.call.hidden = name !== 'call';
  // Skip link always targets the visible view’s <main>.
  els.skipLink.href = name === 'lobby' ? '#main-lobby'
    : name === 'call' ? '#main-call'
    : name === 'invalid' ? '#main-invalid'
    : '#main';
}

function showError(el, msg) {
  el.textContent = msg;
  el.hidden = false;
}
function hideError(el) {
  el.hidden = true;
  el.textContent = '';
}

function trimName(v) {
  return (v || '').trim() || 'Guest';
}

function initialsFor(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  return parts.slice(0, 2).map((w) => w.charAt(0).toUpperCase()).join('');
}

function participantDisplayName(p) {
  if (p && p.name) return p.name;
  return (p && p.identity) || 'Guest';
}

function hasMediaDevices() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function stopStreamTracks(stream) {
  if (!stream) return;
  stream.getTracks().forEach((t) => { try { t.stop(); } catch { /* already stopped */ } });
}

function stopPreview() {
  stopStreamTracks(state.previewStream);
  state.previewStream = null;
  // Stage-8: detach (never stop here) the hidden effects source, and pause
  // the local loop in the lobby — the raw track it drew from just stopped.
  detachFxSourceVideo();
  if (!state.room) stopFxLoop();
  if (els.lobbyPreview) els.lobbyPreview.srcObject = null;
  if (els.lobbyPreviewWrap) els.lobbyPreviewWrap.classList.remove('has-preview');
  if (els.lobbyPreviewEmpty) els.lobbyPreviewEmpty.textContent = PREVIEW_EMPTY_DEFAULT;
}

function attachLobbyPreview() {
  const live = state.previewStream
    ? state.previewStream.getTracks().filter((t) => t.readyState === 'live')
    : [];
  if (live.length === 0) {
    els.lobbyPreview.srcObject = null;
    els.lobbyPreviewWrap.classList.remove('has-preview');
    els.lobbyPreviewEmpty.textContent = PREVIEW_EMPTY_DEFAULT;
    return;
  }
  if (live.some((t) => t.kind === 'video')) {
    const videoTrack = state.previewStream.getVideoTracks().find((t) => t.readyState === 'live') || null;
    if (videoTrack && fxIsActive()) {
      // Stage-8: preview shows the locally processed stream; the hidden
      // source video is fed the raw track (also used for "Sample").
      try { startFxLoop(videoTrack); } catch { /* loop errors surface via fx status */ }
      if (fxState.processedStream && fxState.processedTrack && fxState.processedTrack.readyState === 'live') {
        els.lobbyPreview.srcObject = fxState.processedStream;
        try { const pp = els.lobbyPreview.play(); if (pp && typeof pp.catch === 'function') pp.catch(() => { /* autoplay attr normally handles this */ }); } catch { /* noop */ }
      } else {
        els.lobbyPreview.srcObject = state.previewStream;
      }
    } else {
      if (videoTrack) ensureFxSource(videoTrack); // feeds "Sample my background" even with no effect on
      els.lobbyPreview.srcObject = state.previewStream;
    }
    els.lobbyPreviewWrap.classList.add('has-preview');
    els.lobbyPreviewEmpty.textContent = PREVIEW_EMPTY_DEFAULT;
  } else {
    detachFxSourceVideo();
    stopFxLoop();
    // Audio-only preview: no video to show — don’t fake a black preview box;
    // keep the hint visible with audio-only copy instead.
    els.lobbyPreview.srcObject = null;
    els.lobbyPreviewWrap.classList.remove('has-preview');
    els.lobbyPreviewEmpty.textContent = 'Audio only — your microphone preview is on, but there is no camera preview. Nothing is published until you press “Join call”.';
  }
}

async function postToken(payload) {
  const res = await fetch('/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { res, data };
}

// ---- copy invite (absolute URL; clipboard API with textarea fallback) ----
async function copyInvite() {
  if (!state.roomId || !ROOM_ID_RE.test(state.roomId)) return;
  const url = new URL('/r/' + state.roomId, location.origin).toString();
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      announce('Invite link copied.');
      return;
    }
    throw new Error('clipboard unavailable');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    announce(ok ? 'Invite link copied.' : 'Could not copy automatically — use the link in the address bar to share it.');
  }
}

// ---- routing ----
function roomIdFromPath(pathname) {
  const m = /^\/r\/([^/]+)\/?$/.exec(pathname);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

function enterLobby(roomId) {
  state.roomId = roomId;
  if (state.createdToken && state.createdToken.roomId !== roomId) state.createdToken = null;
  els.lobbyRoomCode.textContent = roomId;
  els.callRoomCode.textContent = roomId;
  els.callHeadingCode.textContent = roomId;
  els.lobbyName.value = state.name || '';
  els.lobbyPin.value = state.pin || '';
  els.audioOnly.checked = !!state.audioOnly;
  hideError(els.lobbyMediaError);
  hideError(els.lobbyJoinError);
  els.micOnlyRow.hidden = true;
  // Feature-detect mediaDevices (secure context / HTTPS or localhost).
  const ok = hasMediaDevices();
  els.lobbyNoMediaDevices.hidden = ok;
  els.enableMediaBtn.disabled = !ok;
  attachLobbyPreview();
  showView('lobby');
  els.lobbyHeading.focus({ preventScroll: true });
}

function enterLanding() {
  state.createdToken = null; // landing re-entry: next join mints fresh
  els.createName.value = state.name || '';
  els.joinName.value = state.name || '';
  els.createPin.value = '';
  els.joinPin.value = '';
  showView('landing');
  els.landingHeading.focus({ preventScroll: true });
}

function enterInvalid(message) {
  els.invalidMessage.textContent = message;
  showView('invalid');
  els.invalidHeading.focus({ preventScroll: true });
}

function route() {
  const path = location.pathname;
  if (path === '/' || path === '') {
    if (state.room) { void leaveCall(false); return; }
    enterLanding();
    return;
  }
  const roomId = roomIdFromPath(path);
  if (roomId !== null) {
    if (!ROOM_ID_RE.test(roomId)) {
      enterInvalid('Check that you copied the whole LoopCall link, including the 12-character room code at the end.');
      return;
    }
    if (state.room) { void leaveCall(false); }
    enterLobby(roomId);
    return;
  }
  enterInvalid('We couldn’t find that page. Check the link and try again.');
}

// ---- landing: create ----
$('#form-create').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  hideError(els.createError);
  const name = trimName(els.createName.value);
  const pin = els.createPin.value.trim();
  const payload = { name };
  if (pin) payload.pin = pin;
  els.createBtn.disabled = true;
  try {
    const { res, data } = await postToken(payload);
    if (!res.ok || !data || !ROOM_ID_RE.test(data.roomId || '')) {
      showError(els.createError, res.status === 429
        ? 'Too many attempts, try again later.'
        : 'Couldn’t create a room just now — try again in a moment.');
      return;
    }
    // Enter the lobby in-page. Keep the create token in memory so pressing
    // “Join call” with the same name/PIN can reuse it instead of minting a
    // second token for the same room (never persisted; cleared on
    // Leave/landing re-entry — see enterLanding/leaveCall).
    state.name = name;
    state.pin = pin;
    state.createdToken = (typeof data.url === 'string' && typeof data.token === 'string')
      ? { roomId: data.roomId, url: data.url, token: data.token, name, pin }
      : null;
    state.previewStream = null;
    state.audioOnly = false;
    history.pushState({}, '', '/r/' + data.roomId);
    enterLobby(data.roomId);
    announce('Room created. You’re in the lobby — enable your camera and mic when ready.');
  } catch {
    showError(els.createError, 'Couldn’t reach the server. Check your connection and try again.');
  } finally {
    els.createBtn.disabled = false;
  }
});

// ---- landing: join by code ----
function normalizeRoomCode(raw) {
  let code = (raw || '').trim();
  const m = /\/r\/([^/?#]+)/.exec(code);
  if (m) code = m[1];
  code = code.split(/[/?#\s]/)[0].toLowerCase();
  return code;
}

$('#form-join').addEventListener('submit', (ev) => {
  ev.preventDefault();
  hideError(els.joinError);
  const code = normalizeRoomCode(els.joinCode.value);
  if (!ROOM_ID_RE.test(code)) {
    showError(els.joinError, 'Enter the 12-character room code from your invite link.');
    els.joinCode.focus();
    return;
  }
  state.name = trimName(els.joinName.value);
  state.pin = els.joinPin.value;
  state.audioOnly = false;
  stopPreview();
  history.pushState({}, '', '/r/' + code);
  enterLobby(code);
  announce('Lobby for room ' + code + '.');
});

// Keep the two landing name fields in sync (one display name, two forms).
[els.createName, els.joinName].forEach((input) => {
  input.addEventListener('input', () => {
    state.name = input.value;
    if (els.createName.value !== input.value) els.createName.value = input.value;
    if (els.joinName.value !== input.value) els.joinName.value = input.value;
  });
});

// ---- lobby: enable camera & mic (preview only, nothing published yet) ----
function handleMediaError(err, audioOnlyWanted) {
  const name = (err && err.name) || '';
  let msg;
  if (name === 'NotAllowedError') {
    msg = audioOnlyWanted
      ? 'Microphone access was blocked. Allow microphone access for LoopCall in your browser’s site settings, then try again — or join the call and listen only.'
      : 'Camera and microphone access was blocked. Allow camera and microphone for LoopCall in your browser’s site settings, then try again — or join with audio only using the button below.';
    if (!audioOnlyWanted) els.micOnlyRow.hidden = false;
    state.audioOnly = true;
    els.audioOnly.checked = true;
  } else if (name === 'NotFoundError') {
    msg = 'No camera or microphone was found on this device. You can still join the call without them.';
  } else if (name === 'NotReadableError') {
    msg = 'Your camera or microphone is already in use by another app. Close it there, then try again — or join without your camera.';
  } else if (!hasMediaDevices()) {
    msg = 'This browser can’t access a camera or microphone here. Open LoopCall over HTTPS or on localhost, then try again.';
  } else {
    msg = 'Couldn’t turn on your camera or microphone' + (name ? ' (' + name + ')' : '') + '. You can still join the call.';
  }
  showError(els.lobbyMediaError, msg);
  announce(msg);
}

async function enableMedia(audioOnlyWanted) {
  // Start fetching the LiveKit bundle in parallel with getUserMedia preview;
  // not awaited here — the join flow awaits the same cached promise.
  preloadLiveKit();
  if (!hasMediaDevices()) {
    handleMediaError(null, audioOnlyWanted);
    return false;
  }
  hideError(els.lobbyMediaError);
  els.micOnlyRow.hidden = true;
  stopPreview();
  const audioConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try {
    const stream = await navigator.mediaDevices.getUserMedia(
      audioOnlyWanted ? { video: false, audio: audioConstraints } : { video: true, audio: audioConstraints }
    );
    state.previewStream = stream;
    state.audioOnly = audioOnlyWanted || !stream.getVideoTracks().length;
    attachLobbyPreview();
    announce(audioOnlyWanted
      ? 'Microphone preview on. Nothing is published until you press “Join call”.'
      : 'Camera and microphone preview on. Nothing is published until you press “Join call”.');
    return true;
  } catch (err) {
    handleMediaError(err, audioOnlyWanted);
    return false;
  }
}

els.enableMediaBtn.addEventListener('click', async () => {
  els.enableMediaBtn.disabled = true;
  try { await enableMedia(els.audioOnly.checked); } finally { els.enableMediaBtn.disabled = !hasMediaDevices(); }
});
$('#btn-lobby-mic-only').addEventListener('click', async () => {
  els.audioOnly.checked = true;
  await enableMedia(true);
});
els.audioOnly.addEventListener('change', () => { state.audioOnly = els.audioOnly.checked; });

// Intent preloads: focusing/pressing a primary button starts the vendor
// fetch early, but a plain landing view (no interaction) fetches zero vendor
// bytes. No idle/background preload — that would defeat the landing win.
[els.createBtn, $('#btn-join-room'), els.enableMediaBtn, $('#btn-lobby-mic-only'), $('#btn-join-call')].forEach((btn) => {
  if (!btn) return;
  btn.addEventListener('focus', preloadLiveKit);
  btn.addEventListener('pointerdown', preloadLiveKit);
});

// ---- call tiles ----
function makeMicIcon() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const capsule = document.createElementNS(NS, 'rect');
  capsule.setAttribute('x', '9'); capsule.setAttribute('y', '3');
  capsule.setAttribute('width', '6'); capsule.setAttribute('height', '11');
  capsule.setAttribute('rx', '3'); capsule.setAttribute('fill', 'currentColor');
  const arc = document.createElementNS(NS, 'path');
  arc.setAttribute('d', 'M5 11a7 7 0 0 0 14 0');
  arc.setAttribute('fill', 'none'); arc.setAttribute('stroke', 'currentColor');
  arc.setAttribute('stroke-width', '2');
  const stem = document.createElementNS(NS, 'path');
  stem.setAttribute('d', 'M12 18v3');
  stem.setAttribute('fill', 'none'); stem.setAttribute('stroke', 'currentColor');
  stem.setAttribute('stroke-width', '2');
  const slash = document.createElementNS(NS, 'line');
  slash.setAttribute('class', 'mic-slash');
  slash.setAttribute('x1', '4'); slash.setAttribute('y1', '20');
  slash.setAttribute('x2', '20'); slash.setAttribute('y2', '4');
  slash.setAttribute('stroke', 'currentColor'); slash.setAttribute('stroke-width', '2.5');
  svg.appendChild(capsule); svg.appendChild(arc); svg.appendChild(stem); svg.appendChild(slash);
  return svg;
}

function audioPublication(participant) {
  if (!participant || !participant.trackPublications || !state.lk) return null;
  let found = null;
  participant.trackPublications.forEach((pub) => {
    if (pub.kind === state.lk.Track.Kind.Audio) found = pub;
  });
  return found;
}

function updateMicIndicator(tile, participant) {
  const pub = audioPublication(participant);
  const muted = !pub || !pub.track || pub.isMuted;
  tile.micEl.dataset.muted = String(muted);
  tile.micEl.setAttribute('aria-label', muted ? 'Microphone muted' : 'Microphone on');
}

// ---- tile helpers (camera tile + separate screen-share tile) ----
function isScreenSharePublication(pub, track) {
  if (!state.lk) return false;
  return !!((pub && pub.source === state.lk.Track.Source.ScreenShare)
    || (track && track.source === state.lk.Track.Source.ScreenShare));
}
function isScreenShareAudioPublication(pub, track) {
  if (!state.lk) return false;
  return !!((pub && pub.source === state.lk.Track.Source.ScreenShareAudio)
    || (track && track.source === state.lk.Track.Source.ScreenShareAudio));
}
function tileMapFor(isShare) {
  return isShare ? state.shareTiles : state.tiles;
}
// Avatar rule (PR#1 QA fix): the initials avatar is hidden whenever a video
// element is attached/rendered in the tile, independent of the publication's
// isMuted flag at attach time. It is re-shown only when no video element is
// attached, or when the video is muted AND has no frames yet.
function syncTileAvatar(tile) {
  if (!tile || !tile.avatarEl) return;
  const el = tile.videoEl;
  if (!el) { tile.avatarEl.hidden = false; return; }
  const hasFrames = el.videoWidth > 0 && el.readyState >= 2;
  if (tile.videoMuted && !hasFrames) { tile.avatarEl.hidden = false; return; }
  tile.avatarEl.hidden = true;
}
function updateHandBadge(tile, raised) {
  if (tile && tile.handBadge) tile.handBadge.hidden = !raised;
}
function applyHandState(identity) {
  if (!identity) return;
  const raised = !!state.handByIdentity.get(identity);
  updateHandBadge(state.tiles.get(identity), raised);
  updateHandBadge(state.shareTiles.get(identity), raised);
  const localId = state.room && state.room.localParticipant && state.room.localParticipant.identity;
  if (els.localHandBadge && identity === localId) els.localHandBadge.hidden = !raised;
}
function floatReactionOn(container, owner, emoji) {
  if (!container) return;
  if (owner && owner.reactionEl) { owner.reactionEl.remove(); owner.reactionEl = null; }
  if (owner && owner.reactionTimer) { clearTimeout(owner.reactionTimer); owner.reactionTimer = null; }
  const el = document.createElement('div');
  el.className = 'reaction-float';
  el.setAttribute('aria-hidden', 'true');
  el.textContent = emoji;
  container.appendChild(el);
  if (owner) {
    owner.reactionEl = el;
    owner.reactionTimer = setTimeout(() => {
      el.remove();
      if (owner.reactionEl === el) owner.reactionEl = null;
      owner.reactionTimer = null;
    }, 2600);
  } else {
    setTimeout(() => { el.remove(); }, 2600);
  }
}
function showReactionFloat(participant, emoji) {
  if (!participant) return;
  const isLocal = state.room && participant === state.room.localParticipant;
  if (isLocal) { floatReactionOn(els.localPreview.parentElement, localReactionOwner, emoji); return; }
  const tile = state.tiles.get(participant.identity)
    || state.shareTiles.get(participant.identity)
    || ensureTile(participant);
  floatReactionOn(tile.el, tile, emoji);
}

function ensureTile(participant, isShare = false) {
  const identity = participant.identity;
  const map = tileMapFor(isShare);
  const existing = map.get(identity);
  if (existing) return existing;

  const el = document.createElement('div');
  el.className = isShare ? 'tile share-tile' : 'tile';
  el.dataset.identity = identity;
  el.dataset.source = isShare ? 'screen_share' : 'camera';

  const avatarEl = document.createElement('div');
  avatarEl.className = 'tile-avatar';
  const circle = document.createElement('div');
  circle.className = 'avatar-circle';
  circle.setAttribute('aria-hidden', 'true');
  circle.textContent = initialsFor(participantDisplayName(participant));
  avatarEl.appendChild(circle);

  const label = document.createElement('p');
  label.className = 'tile-label';
  const micEl = document.createElement('span');
  micEl.className = 'mic-indicator';
  micEl.dataset.muted = 'true';
  micEl.setAttribute('role', 'img');
  micEl.setAttribute('aria-label', 'Microphone muted');
  micEl.appendChild(makeMicIcon());
  const micText = document.createElement('span');
  micText.className = 'mic-text';
  micText.textContent = 'Muted';
  micEl.appendChild(micText);
  const nameEl = document.createElement('span');
  nameEl.className = 'tile-name';
  nameEl.textContent = participantDisplayName(participant);
  const handBadge = document.createElement('span');
  handBadge.className = 'hand-badge';
  handBadge.hidden = !state.handByIdentity.get(identity);
  handBadge.textContent = '✋';
  const handSr = document.createElement('span');
  handSr.className = 'sr-only';
  handSr.textContent = 'hand raised';
  handBadge.appendChild(handSr);
  label.appendChild(micEl);
  label.appendChild(handBadge);
  label.appendChild(nameEl);
  if (isShare) {
    const kindEl = document.createElement('span');
    kindEl.className = 'tile-kind';
    kindEl.textContent = 'Screen';
    label.appendChild(kindEl);
  }

  el.appendChild(avatarEl);
  el.appendChild(label);

  const tile = {
    el, avatarEl, circle, micEl, nameEl, handBadge,
    videoEl: null, audioEl: null, participant, isShare,
    videoMuted: false, reactionEl: null, reactionTimer: null,
  };
  map.set(identity, tile);
  // Stable join order: append on connect, never re-sort other tiles.
  // (A share tile is only *visually* first via CSS `order`, DOM order of
  // the camera tiles is untouched.)
  els.videoGrid.appendChild(el);
  updateMicIndicator(tile, participant);
  return tile;
}

function destroyTile(map, identity) {
  const tile = map.get(identity);
  if (!tile) return;
  if (tile.reactionTimer) { clearTimeout(tile.reactionTimer); tile.reactionTimer = null; }
  if (tile.reactionEl) { tile.reactionEl.remove(); tile.reactionEl = null; }
  if (tile.videoEl) { tile.videoEl.remove(); tile.videoEl = null; }
  if (tile.audioEl) { tile.audioEl.remove(); tile.audioEl = null; }
  tile.el.remove();
  map.delete(identity);
}

function removeTile(participant) {
  destroyTile(state.tiles, participant.identity);
  destroyTile(state.shareTiles, participant.identity);
  state.handByIdentity.delete(participant.identity);
}

function attachTrackToTile(participant, track, publication) {
  if (!state.lk) return; // only reachable via join-flow events, which load lk first
  const Track = state.lk.Track;
  const isShareVideo = track.kind === Track.Kind.Video && isScreenSharePublication(publication, track);
  const isShareAudio = track.kind === Track.Kind.Audio && isScreenShareAudioPublication(publication, track);
  const tile = ensureTile(participant, isShareVideo || isShareAudio);
  tile.participant = participant;
  tile.nameEl.textContent = participantDisplayName(participant);
  tile.circle.textContent = initialsFor(participantDisplayName(participant));
  if (track.kind === Track.Kind.Video) {
    if (tile.videoEl) {
      try { track.detach(tile.videoEl); } catch { /* noop */ }
      tile.videoEl.remove();
      tile.videoEl = null;
    }
    const el = track.attach();
    el.autoplay = true;
    el.playsInline = true;
    if (isShareVideo) el.classList.add('share-video');
    tile.el.insertBefore(el, tile.avatarEl);
    tile.videoEl = el;
    // Avatar fix: hide based on the attached/rendered video element itself,
    // not on publication.isMuted at this instant (PR#1 QA bug).
    tile.videoMuted = !!(publication && publication.isMuted);
    el.addEventListener('playing', () => { tile.videoMuted = false; syncTileAvatar(tile); });
    el.addEventListener('emptied', () => syncTileAvatar(tile));
    syncTileAvatar(tile);
  } else if (track.kind === Track.Kind.Audio) {
    if (tile.audioEl) {
      try { track.detach(tile.audioEl); } catch { /* noop */ }
      tile.audioEl.remove();
      tile.audioEl = null;
    }
    const el = track.attach();
    el.className = 'tile-audio';
    el.autoplay = true;
    tile.el.appendChild(el);
    tile.audioEl = el;
  }
  updateMicIndicator(tile, participant);
}

function detachTrackFromTile(participant, track, publication) {
  if (!state.lk) return; // only reachable via join-flow events, which load lk first
  const Track = state.lk.Track;
  const isShareVideo = track.kind === Track.Kind.Video && isScreenSharePublication(publication, track);
  const isShareAudio = track.kind === Track.Kind.Audio && isScreenShareAudioPublication(publication, track);
  if (isShareVideo) {
    // Screen share ended/unpublished for this participant: remove the whole
    // share tile (its camera tile is a separate entry and stays put).
    destroyTile(state.shareTiles, participant.identity);
    return;
  }
  const tile = tileMapFor(isShareAudio).get(participant.identity)
    || state.tiles.get(participant.identity);
  if (!tile) return;
  if (track.kind === Track.Kind.Video) {
    if (tile.videoEl) {
      try { track.detach(tile.videoEl); } catch { /* noop */ }
      tile.videoEl.remove();
      tile.videoEl = null;
    }
    tile.videoMuted = false;
    syncTileAvatar(tile);
  } else if (track.kind === Track.Kind.Audio) {
    if (tile.audioEl) {
      try { track.detach(tile.audioEl); } catch { /* noop */ }
      tile.audioEl.remove();
      tile.audioEl = null;
    }
  }
  updateMicIndicator(tile, participant);
}

// ---- local self-view PiP (mirrored; local element only) ----
function localMicEnabled() {
  const lp = state.room && state.room.localParticipant;
  if (!lp) return false;
  if (typeof lp.isMicrophoneEnabled === 'function') return lp.isMicrophoneEnabled();
  if (!state.lk) return false;
  const pub = lp.getTrackPublication && lp.getTrackPublication(state.lk.Track.Source.Microphone);
  return !!(pub && pub.track && !pub.isMuted);
}
function localCameraEnabled() {
  const lp = state.room && state.room.localParticipant;
  if (!lp) return false;
  if (typeof lp.isCameraEnabled === 'function') return lp.isCameraEnabled();
  if (!state.lk) return false;
  const pub = lp.getTrackPublication && lp.getTrackPublication(state.lk.Track.Source.Camera);
  return !!(pub && pub.track && !pub.isMuted);
}

function ensureLocalAvatar() {
  let circle = els.localAvatar.querySelector('.avatar-circle');
  if (!circle) {
    circle = document.createElement('div');
    circle.className = 'avatar-circle';
    circle.setAttribute('aria-hidden', 'true');
    els.localAvatar.appendChild(circle);
  }
  circle.textContent = initialsFor(state.name || 'You');
}

function updateLocalPip() {
  const lp = state.room && state.room.localParticipant;
  let cameraTrack = null;
  let muted = true;
  if (lp && lp.getTrackPublication && state.lk) {
    const pub = lp.getTrackPublication(state.lk.Track.Source.Camera);
    if (pub) { cameraTrack = pub.track || null; muted = !!pub.isMuted; }
  }
  if (cameraTrack && !muted) {
    cameraTrack.attach(els.localPreview);
    els.localPreview.muted = true;
    els.localPreview.autoplay = true;
    els.localPreview.playsInline = true;
    els.localPreview.hidden = false;
    els.localAvatar.hidden = true;
  } else {
    if (cameraTrack) { try { cameraTrack.detach(els.localPreview); } catch { /* noop */ } }
    els.localPreview.srcObject = null;
    els.localPreview.hidden = true;
    ensureLocalAvatar();
    els.localAvatar.hidden = false;
  }
}

// ---- persistent control bar ----
// aria-pressed="true" means the “off/muting” action is active (mic muted /
// camera off); the visible + aria-label always name the next action.
function syncControls() {
  const micOn = localMicEnabled();
  els.btnMic.setAttribute('aria-pressed', String(!micOn));
  els.btnMic.setAttribute('aria-label', micOn ? 'Mute microphone' : 'Unmute microphone');
  els.btnMic.querySelector('.control-text').textContent = micOn ? 'Mute mic' : 'Unmute mic';

  const camOn = localCameraEnabled();
  els.btnCamera.setAttribute('aria-pressed', String(!camOn));
  els.btnCamera.setAttribute('aria-label', camOn ? 'Turn camera off' : 'Turn camera on');
  els.btnCamera.querySelector('.control-text').textContent = camOn ? 'Camera off' : 'Camera on';
  syncShareControls();
  syncHandControls();
  syncEffectsControls();
}

els.btnMic.addEventListener('click', async () => {
  const lp = state.room && state.room.localParticipant;
  if (!lp || state.leaving) return;
  const next = !localMicEnabled();
  try {
    await lp.setMicrophoneEnabled(next);
    syncControls();
    announce(next ? 'Microphone on.' : 'Microphone muted.');
  } catch {
    announce('Couldn’t change your microphone. Please try again.');
  }
});

els.btnCamera.addEventListener('click', async () => {
  const lp = state.room && state.room.localParticipant;
  if (!lp || state.leaving) return;
  const next = !localCameraEnabled();
  try {
    await lp.setCameraEnabled(next);
    if (next && fxIsActive()) {
      // Enabling the camera with an effect selected publishes processed video.
      await applyFxWithFallback(fxCloneSettings(fxState.appliedSettings));
    }
    if (!next) stopFxLoop(); // keep the processed track instance for a quick re-enable
    syncControls();
    updateLocalPip();
    announce(next ? 'Camera on.' : 'Camera off.');
  } catch {
    announce('Couldn’t change your camera. Please try again.');
  }
});

els.btnLeave.addEventListener('click', () => { void leaveCall(true); });

// ---- Stage-3 data messages (chat / reactions / hand) ----
// One mechanism for all three: reliable publishData on topic 'loopcall'
// (PROTOCOL v0.2). Hand state is NOT mirrored via participant attributes.
// Packets are not buffered/replayed by LiveKit: no chat history — a new
// joiner starts with an empty chat. That is the documented limitation.
async function publishDataMessage(obj) {
  const lp = state.room && state.room.localParticipant;
  if (!lp || typeof lp.publishData !== 'function') throw new Error('not connected');
  const data = new TextEncoder().encode(JSON.stringify(obj));
  await lp.publishData(data, { reliable: true, topic: DATA_TOPIC });
}

function chatTimestamp() {
  try { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  catch { return ''; }
}

function renderChatMessage(name, text, own) {
  if (!els.chatMessages) return;
  const empty = els.chatMessages.querySelector('.chat-empty');
  if (empty) empty.remove();
  const row = document.createElement('div');
  row.className = own ? 'chat-msg own' : 'chat-msg';
  const meta = document.createElement('div');
  meta.className = 'chat-meta';
  const sender = document.createElement('span');
  sender.className = 'chat-sender';
  sender.textContent = name;
  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = chatTimestamp();
  meta.appendChild(sender);
  meta.appendChild(time);
  const body = document.createElement('div');
  body.className = 'chat-text';
  body.textContent = text;
  row.appendChild(meta);
  row.appendChild(body);
  els.chatMessages.appendChild(row);
  while (els.chatMessages.children.length > 200) els.chatMessages.firstElementChild.remove();
  els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
}

function syncChatBadge() {
  const n = state.unreadChat;
  if (els.chatUnread) {
    els.chatUnread.hidden = n === 0;
    els.chatUnread.textContent = n > 99 ? '99+' : String(n);
  }
  if (els.btnChat) {
    els.btnChat.setAttribute('aria-label', n > 0 ? 'Chat, ' + n + ' unread messages' : 'Chat');
  }
}

function setChatOpen(open, returnFocus = false) {
  state.chatOpen = open;
  if (els.chatPanel) els.chatPanel.hidden = !open;
  if (els.btnChat) {
    els.btnChat.setAttribute('aria-pressed', String(open));
    els.btnChat.setAttribute('aria-expanded', String(open));
  }
  if (open) {
    state.unreadChat = 0;
    syncChatBadge();
    if (els.chatInput) els.chatInput.focus();
  } else if (returnFocus && els.btnChat) {
    els.btnChat.focus();
  }
}

function setReactionOpen(open) {
  if (els.reactionPopover) els.reactionPopover.hidden = !open;
  if (els.btnReact) {
    els.btnReact.setAttribute('aria-pressed', String(open));
    els.btnReact.setAttribute('aria-expanded', String(open));
  }
  if (open && els.reactionPopover) {
    const first = els.reactionPopover.querySelector('.reaction-btn');
    if (first) first.focus();
  }
}
function reactionPopoverOpen() {
  return !!(els.reactionPopover && !els.reactionPopover.hidden);
}

function syncHandControls() {
  if (!els.btnHand) return;
  const raised = !!state.handRaised;
  els.btnHand.setAttribute('aria-pressed', String(raised));
  const label = raised ? 'Lower hand' : 'Raise hand';
  els.btnHand.setAttribute('aria-label', label);
  const textEl = els.btnHand.querySelector('.control-text');
  if (textEl) textEl.textContent = label;
}

function setHandRaised(identity, raised) {
  state.handByIdentity.set(identity, !!raised);
  applyHandState(identity);
}

// Defensive receive path: any malformed payload / wrong types / unknown
// kind is ignored. All rendering below uses textContent only.
function handleDataReceived(payload, participant) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch { return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const senderId = (participant && participant.identity) || '';
  const senderName = participantDisplayName(participant);
  if (parsed.kind === 'chat') {
    if (typeof parsed.text !== 'string') return;
    const text = parsed.text.trim();
    if (!text || text.length > CHAT_MAX_CHARS) return;
    renderChatMessage(senderName, text, false);
    if (!state.chatOpen) { state.unreadChat += 1; syncChatBadge(); }
  } else if (parsed.kind === 'reaction') {
    if (typeof parsed.emoji !== 'string' || !ALLOWED_REACTION_SET.has(parsed.emoji)) return;
    showReactionFloat(participant, parsed.emoji);
  } else if (parsed.kind === 'hand') {
    if (typeof parsed.raised !== 'boolean' || !senderId) return;
    setHandRaised(senderId, parsed.raised);
    announce(senderName + (parsed.raised ? ' raised their hand.' : ' lowered their hand.'));
  }
  // Unknown kinds are ignored by design.
}

// ---- screen share ----
function screenShareSupported() {
  return !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
}
function localScreenSharePublication() {
  const lp = state.room && state.room.localParticipant;
  if (!lp || !lp.getTrackPublication) return null;
  if (!state.lk) return null;
  try { return lp.getTrackPublication(state.lk.Track.Source.ScreenShare) || null; } catch { return null; }
}
const shareEndedWatched = new WeakSet();
function watchShareTrackEnded(pub) {
  const mt = pub && pub.track && pub.track.mediaStreamTrack;
  if (!mt || shareEndedWatched.has(mt)) return;
  shareEndedWatched.add(mt);
  try { mt.contentHint = 'detail'; } catch { /* contentHint unsupported */ }
  mt.addEventListener('ended', () => {
    syncShareControls();
    announce('Screen sharing stopped.');
  }, { once: true });
}
function syncShareControls() {
  if (!els.btnShare) return;
  const supported = screenShareSupported();
  const pub = localScreenSharePublication();
  const sharing = !!(pub && pub.track && !pub.isMuted);
  state.sharing = sharing;
  els.btnShare.disabled = !supported;
  if (!supported) {
    els.btnShare.title = "Screen sharing isn't supported in this browser";
    els.btnShare.setAttribute('aria-label', "Share screen (not supported in this browser)");
  } else if (!sharing) {
    els.btnShare.title = 'Share a window, screen or tab';
    els.btnShare.setAttribute('aria-label', 'Share screen');
  } else {
    els.btnShare.title = 'Share a window, screen or tab';
    els.btnShare.setAttribute('aria-label', 'Stop sharing screen');
  }
  els.btnShare.setAttribute('aria-pressed', String(sharing));
  const textEl = els.btnShare.querySelector('.control-text');
  if (textEl) textEl.textContent = sharing ? 'Stop sharing' : 'Share screen';
  if (els.sharePill) els.sharePill.hidden = !sharing;
}
async function toggleScreenShare() {
  const lp = state.room && state.room.localParticipant;
  if (!lp || state.leaving) return;
  if (!screenShareSupported()) {
    announce("Screen sharing isn't supported in this browser.");
    return;
  }
  const pub = localScreenSharePublication();
  const isSharing = !!(pub && pub.track && !pub.isMuted);
  try {
    if (isSharing) {
      await lp.setScreenShareEnabled(false);
      announce('Screen sharing stopped.');
    } else {
      await lp.setScreenShareEnabled(true);
      watchShareTrackEnded(localScreenSharePublication());
      announce('You are sharing your screen.');
    }
  } catch (err) {
    const name = (err && err.name) || '';
    announce(name === 'NotAllowedError'
      ? 'Screen sharing was cancelled or blocked. Try again and choose a window, screen or tab.'
      : 'Couldn’t start screen sharing. Please try again.');
  } finally {
    syncShareControls();
  }
}

// ---- stats panel ----
function upsertStatsRow(key, text) {
  let row = state.statsRows.get(key);
  if (!row) {
    row = document.createElement('div');
    row.className = key === '__empty' ? 'stats-row stats-empty' : 'stats-row';
    state.statsRows.set(key, row);
    if (els.statsList) els.statsList.appendChild(row);
  }
  if (row.textContent !== text) row.textContent = text;
}
function clearStatsRows() {
  state.statsRows.clear();
  state.statsPrev.clear();
  if (els.statsList) els.statsList.replaceChildren();
}
async function pollStats() {
  if (!state.statsOpen || !state.room || state.statsInflight) return;
  state.statsInflight = true;
  const seen = new Set();
  try {
    if (!state.lk) return; // stats only poll inside a call, where lk is loaded
    const Track = state.lk.Track;
    const room = state.room;
    const participants = [];
    if (room.localParticipant) participants.push({ p: room.localParticipant, local: true });
    if (room.remoteParticipants) {
      room.remoteParticipants.forEach((p) => participants.push({ p, local: false }));
    }
    for (const { p, local } of participants) {
      if (!state.statsOpen || state.room !== room) break;
      if (!p || !p.trackPublications) continue;
      const pubs = [];
      p.trackPublications.forEach((pub) => {
        if (pub.kind === Track.Kind.Video && pub.track && typeof pub.track.getRTCStatsReport === 'function') pubs.push(pub);
      });
      for (const pub of pubs) {
        let report = null;
        try { report = await pub.track.getRTCStatsReport(); } catch { report = null; }
        if (!report) continue;
        let width = null; let height = null; let fps = null;
        let bytes = null; let bytesLabel = '';
        let rttMs = null; let jitterMs = null;
        report.forEach((s) => {
          if (s.type === 'inbound-rtp') {
            if (s.frameWidth) width = s.frameWidth;
            if (s.frameHeight) height = s.frameHeight;
            if (typeof s.framesPerSecond === 'number') fps = s.framesPerSecond;
            if (typeof s.bytesReceived === 'number') { bytes = s.bytesReceived; bytesLabel = 'bytes received'; }
          } else if (s.type === 'outbound-rtp') {
            if (s.frameWidth) width = s.frameWidth;
            if (s.frameHeight) height = s.frameHeight;
            if (typeof s.framesPerSecond === 'number') fps = s.framesPerSecond;
            if (typeof s.bytesSent === 'number') { bytes = s.bytesSent; bytesLabel = 'bytes sent'; }
          } else if (s.type === 'remote-inbound-rtp') {
            if (typeof s.roundTripTime === 'number') rttMs = Math.round(s.roundTripTime * 1000);
            if (typeof s.jitter === 'number') jitterMs = Math.round(s.jitter * 1000);
          }
        });
        const sourceLabel = pub.source === Track.Source.ScreenShare ? 'screen' : 'camera';
        const key = p.identity + ':' + sourceLabel;
        seen.add(key);
        const now = Date.now();
        let bitrateText = '';
        if (typeof bytes === 'number') {
          const prev = state.statsPrev.get(key);
          if (prev && now > prev.at && bytes >= prev.bytes) {
            const kbps = Math.round(((bytes - prev.bytes) * 8) / ((now - prev.at) / 1000) / 1000);
            bitrateText = 'bitrate ' + kbps + ' kbps';
          } else {
            bitrateText = bytesLabel + ' ' + bytes;
          }
          state.statsPrev.set(key, { bytes, at: now });
        }
        const parts = [participantDisplayName(p) + (local ? ' (you)' : '') + ' · ' + sourceLabel];
        if (width && height) parts.push(width + '×' + height);
        if (typeof fps === 'number') parts.push(Math.round(fps) + ' fps');
        if (bitrateText) parts.push(bitrateText);
        if (rttMs !== null) parts.push('RTT ' + rttMs + ' ms');
        if (jitterMs !== null) parts.push('jitter ' + jitterMs + ' ms');
        upsertStatsRow(key, parts.join(' · '));
      }
    }
    if (seen.size === 0 && state.statsOpen && state.room === room) {
      upsertStatsRow('__empty', 'No video stats yet.');
      seen.add('__empty');
    }
    for (const [key, row] of [...state.statsRows.entries()]) {
      if (!seen.has(key)) { row.remove(); state.statsRows.delete(key); state.statsPrev.delete(key); }
    }
  } catch { /* stats are best-effort; never crash the call UI */ }
  finally { state.statsInflight = false; }
}
function setStatsOpen(open) {
  state.statsOpen = open;
  if (els.statsPanel) els.statsPanel.hidden = !open;
  if (els.btnStats) {
    els.btnStats.setAttribute('aria-pressed', String(open));
    els.btnStats.setAttribute('aria-expanded', String(open));
    els.btnStats.setAttribute('aria-label', open ? 'Hide call stats' : 'Show call stats');
  }
  if (open) {
    clearStatsRows();
    void pollStats();
    state.statsTimer = setInterval(() => { void pollStats(); }, 1000);
  } else {
    stopStatsPolling();
  }
}
function stopStatsPolling() {
  if (state.statsTimer) { clearInterval(state.statsTimer); state.statsTimer = null; }
}

function resetCallStage3Ui() {
  stopStatsPolling();
  state.statsOpen = false;
  state.chatOpen = false;
  state.unreadChat = 0;
  state.handRaised = false;
  state.sharing = false;
  state.handByIdentity.clear();
  if (els.chatPanel) els.chatPanel.hidden = true;
  if (els.statsPanel) els.statsPanel.hidden = true;
  if (els.reactionPopover) els.reactionPopover.hidden = true;
  if (els.sharePill) els.sharePill.hidden = true;
  if (els.chatMessages) els.chatMessages.replaceChildren();
  if (els.chatInput) els.chatInput.value = '';
  if (els.localHandBadge) els.localHandBadge.hidden = true;
  if (localReactionOwner.reactionEl) { localReactionOwner.reactionEl.remove(); localReactionOwner.reactionEl = null; }
  if (localReactionOwner.reactionTimer) { clearTimeout(localReactionOwner.reactionTimer); localReactionOwner.reactionTimer = null; }
  clearStatsRows();
  syncChatBadge();
  syncHandControls();
  syncShareControls();
  if (els.btnChat) { els.btnChat.setAttribute('aria-pressed', 'false'); els.btnChat.setAttribute('aria-expanded', 'false'); }
  if (els.btnReact) { els.btnReact.setAttribute('aria-pressed', 'false'); els.btnReact.setAttribute('aria-expanded', 'false'); }
  if (els.btnStats) { els.btnStats.setAttribute('aria-pressed', 'false'); els.btnStats.setAttribute('aria-expanded', 'false'); }
  resetFxUiForLeave(); // Stage-8: stop engine, reset selects, panel back to lobby
}

// ---- Stage-3 control wiring ----
if (els.btnChat) els.btnChat.addEventListener('click', () => setChatOpen(!state.chatOpen));
if (els.btnCloseChat) els.btnCloseChat.addEventListener('click', () => setChatOpen(false, true));
if (els.formChat) els.formChat.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!els.chatInput) return;
  const text = els.chatInput.value.trim();
  if (!text) return;
  const clipped = text.slice(0, CHAT_MAX_CHARS);
  els.chatInput.value = '';
  try {
    await publishDataMessage({ kind: 'chat', text: clipped });
    const lp = state.room && state.room.localParticipant;
    renderChatMessage(lp ? participantDisplayName(lp) : (state.name || 'You'), clipped, true);
  } catch {
    els.chatInput.value = text;
    announce('Couldn’t send your message. Please try again.');
  }
});
if (els.btnReact) els.btnReact.addEventListener('click', () => setReactionOpen(!reactionPopoverOpen()));
if (els.reactionPopover) {
  els.reactionPopover.querySelectorAll('.reaction-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const emoji = btn.dataset.emoji || '';
      setReactionOpen(false);
      if (els.btnReact) els.btnReact.focus();
      if (!ALLOWED_REACTION_SET.has(emoji)) return;
      try {
        await publishDataMessage({ kind: 'reaction', emoji });
        const lp = state.room && state.room.localParticipant;
        if (lp) showReactionFloat(lp, emoji);
      } catch {
        announce('Couldn’t send that reaction.');
      }
    });
  });
}
document.addEventListener('click', (ev) => {
  if (!reactionPopoverOpen()) return;
  const target = ev.target;
  if (els.reactionPopover.contains(target) || (els.btnReact && els.btnReact.contains(target))) return;
  setReactionOpen(false);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (reactionPopoverOpen()) { setReactionOpen(false); if (els.btnReact) els.btnReact.focus(); }
  else if (fxState.effectsOpen && els.effectsPanel && els.effectsDock && els.effectsPanel.parentElement === els.effectsDock) { setEffectsOpen(false); if (els.btnEffects) els.btnEffects.focus(); }
  else if (state.statsOpen) setStatsOpen(false);
  else if (state.chatOpen) setChatOpen(false, true);
});
if (els.btnHand) els.btnHand.addEventListener('click', async () => {
  const lp = state.room && state.room.localParticipant;
  if (!lp || state.leaving) return;
  const next = !state.handRaised;
  state.handRaised = next;
  setHandRaised(lp.identity, next);
  syncHandControls();
  try {
    await publishDataMessage({ kind: 'hand', raised: next });
    announce(next ? 'You raised your hand.' : 'You lowered your hand.');
  } catch {
    state.handRaised = !next;
    setHandRaised(lp.identity, !next);
    syncHandControls();
    announce('Couldn’t update your hand. Please try again.');
  }
});
if (els.btnShare) els.btnShare.addEventListener('click', () => { void toggleScreenShare(); });
if (els.btnStopShare) els.btnStopShare.addEventListener('click', () => { void toggleScreenShare(); });
if (els.btnStats) els.btnStats.addEventListener('click', () => setStatsOpen(!state.statsOpen));
if (els.btnCloseStats) els.btnCloseStats.addEventListener('click', () => { setStatsOpen(false); els.btnStats.focus(); });

// ---- Stage-8 video effects: filters + background replacement ----
// Local-only canvas processing: a hidden <video> is fed the RAW camera
// track, frames are drawn to a capped 960x540 canvas at ~30 fps, and
// canvas.captureStream(30) becomes the published track when an effect is
// on. No ML segmentation: blur uses a fixed centered ellipse mask, and
// solid/gradient backgrounds use RGB-distance chroma keying against a
// key colour (best with a plain solid wall). ctx.filter is unsupported in
// older Safari, where filter/blur simply degrade to the unfiltered draw.
const FX_FILTER_PRESETS = {
  none: '',
  grayscale: 'grayscale(1)',
  sepia: 'sepia(0.85)',
  invert: 'invert(1)',
  warm: 'sepia(0.35) saturate(1.3) hue-rotate(-10deg)',
  cool: 'saturate(1.1) hue-rotate(15deg) brightness(1.05)',
  vivid: 'saturate(1.6) contrast(1.15)',
};
const FX_BG_VALUES = new Set(['none', 'blur', 'solid', 'gradient-studio', 'gradient-sunset']);
const FX_KEY_TH1 = 60;
const FX_KEY_TH2 = 110;
function fxNoneSettings() { return { filter: 'none', bg: 'none', keyColor: [0, 255, 0], bgColor: [59, 130, 246] }; }
const fxState = {
  settings: fxNoneSettings(),
  appliedSettings: fxNoneSettings(),
  effectsOpen: false,
  applying: false,
  pendingApply: false,
  running: false,
  rafId: null,
  lastFrameAt: 0,
  busy: false,
  lastProcessMs: 0,
  consecutiveErrors: 0,
  consecutiveSuccesses: 0,
  errorNotified: false,
  strikeRestartUsed: false,
  sourceTrack: null,
  ownedRawTrack: null,
  sourceVideoTrack: null,
  processedTrack: null,
  processedStream: null,
  publishedProcessed: false,
  outCanvas: null, tempCanvas: null, bgCanvas: null,
  outCtx: null, tempCtx: null, bgCtx: null,
  width: 0, height: 0,
  bgDirty: true,
  bgImageData: null,
};
function fxCloneSettings(s) {
  return { filter: s.filter, bg: s.bg, keyColor: [...s.keyColor], bgColor: [...s.bgColor] };
}
function fxIsActive(settings) {
  const s = settings || fxState.settings;
  return s.filter !== 'none' || s.bg !== 'none';
}
function parseFxHexColor(v, fallback) {
  const m = /^#([0-9a-f]{6})$/i.exec(v || '');
  if (!m) return [...fallback];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function fxRgbToHex(rgb) {
  const part = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return '#' + part(rgb[0]) + part(rgb[1]) + part(rgb[2]);
}
function setFxStatus(msg) { if (els.fxStatus) els.fxStatus.textContent = msg || ''; }
function cameraPublication() {
  const lp = state.room && state.room.localParticipant;
  if (!lp || !state.lk || !lp.getTrackPublication) return null;
  try { return lp.getTrackPublication(state.lk.Track.Source.Camera) || null; } catch { return null; }
}
function previewVideoTrack() {
  if (!state.previewStream) return null;
  return state.previewStream.getVideoTracks().find((t) => t.readyState === 'live') || null;
}
function getRawCameraTrack() {
  const preview = previewVideoTrack();
  if (preview && preview !== fxState.processedTrack) return preview;
  if (fxState.sourceTrack && fxState.sourceTrack.readyState === 'live' && fxState.sourceTrack !== fxState.processedTrack) return fxState.sourceTrack;
  const pub = cameraPublication();
  const mt = pub && pub.track && pub.track.mediaStreamTrack;
  if (mt && mt.readyState === 'live' && mt !== fxState.processedTrack) return mt;
  return null;
}
function ensureFxCanvases() {
  if (fxState.outCanvas) return;
  fxState.outCanvas = document.createElement('canvas');
  fxState.tempCanvas = document.createElement('canvas');
  fxState.bgCanvas = document.createElement('canvas');
  fxState.outCtx = fxState.outCanvas.getContext('2d', { willReadFrequently: true });
  fxState.tempCtx = fxState.tempCanvas.getContext('2d', { willReadFrequently: true });
  fxState.bgCtx = fxState.bgCanvas.getContext('2d', { willReadFrequently: true });
}
function fxDesiredSize(w, h) {
  if (!w || !h) { w = 640; h = 480; }
  const scale = Math.min(1, 960 / w, 540 / h);
  const even = (n) => Math.max(16, Math.round((n * scale) / 2) * 2);
  return { width: even(w), height: even(h) };
}
function resizeFxCanvases(w, h) {
  ensureFxCanvases();
  if (fxState.width === w && fxState.height === h) return;
  fxState.width = w; fxState.height = h;
  fxState.outCanvas.width = w; fxState.outCanvas.height = h;
  fxState.tempCanvas.width = w; fxState.tempCanvas.height = h;
  fxState.bgCanvas.width = w; fxState.bgCanvas.height = h;
  fxState.bgDirty = true;
  fxState.bgImageData = null;
}
function sizeFxForTrack(track) {
  let w = 0; let h = 0;
  try {
    const s = track && track.getSettings ? track.getSettings() : null;
    if (s && s.width && s.height) { w = s.width; h = s.height; }
  } catch { /* fall through to video element / defaults */ }
  if ((!w || !h) && els.fxSource && els.fxSource.videoWidth) { w = els.fxSource.videoWidth; h = els.fxSource.videoHeight; }
  const d = fxDesiredSize(w, h);
  resizeFxCanvases(d.width, d.height);
}
function ensureFxSource(track) {
  if (!track || !els.fxSource) return false;
  fxState.sourceTrack = track;
  if (fxState.sourceVideoTrack === track && els.fxSource.srcObject) return true;
  try { els.fxSource.srcObject = new MediaStream([track]); } catch { return false; }
  fxState.sourceVideoTrack = track;
  els.fxSource.muted = true;
  try {
    const p = els.fxSource.play();
    if (p && typeof p.catch === 'function') p.catch(() => { /* first frame arrives via rAF once playing */ });
  } catch { /* not playing yet; draw attempts skip until readyState >= 2 */ }
  return true;
}
function detachFxSourceVideo() {
  if (els.fxSource) { try { els.fxSource.srcObject = null; } catch { /* noop */ } }
  fxState.sourceVideoTrack = null;
  fxState.sourceTrack = null;
}
// Raw-track ownership (Stage-8 fix round): a track that came from the lobby
// previewStream is owned by stopPreview(); a track LiveKit acquired via
// setCameraEnabled and that we swapped out with replaceTrack(..., userProvided)
// is owned by fx (nothing else will stop it). Record ownership at swap-out.
function fxTrackIsPreviewOwned(track) {
  return !!(track && state.previewStream && state.previewStream.getVideoTracks().includes(track));
}
function recordFxOwnedRawTrack(track) {
  if (!track || track === fxState.processedTrack || fxTrackIsPreviewOwned(track)) return;
  const previous = fxState.ownedRawTrack;
  fxState.ownedRawTrack = track;
  // Superseded owned track: stop it now unless the engine is still drawing
  // from it (it would be fxState.sourceTrack in that case).
  if (previous && previous !== track && previous !== fxState.sourceTrack && !fxTrackIsPreviewOwned(previous)) {
    try { previous.stop(); } catch { /* already stopped */ }
  }
}
function clearFxOwnedRawTrack(track) {
  if (!fxState.ownedRawTrack) return;
  if (!track || fxState.ownedRawTrack === track) fxState.ownedRawTrack = null;
}
function noteFxFrameSuccess() {
  fxState.consecutiveErrors = 0;
  fxState.consecutiveSuccesses += 1;
  if (fxState.consecutiveSuccesses >= 10) {
    // Sustained recovery: allow a future failure to announce again, and
    // re-arm the one-shot loop restart below.
    fxState.errorNotified = false;
    fxState.strikeRestartUsed = false;
  }
}
function renderFxBgCanvas() {
  if (!fxState.bgCtx || !fxState.width || !fxState.height) return;
  const { width: w, height: h } = fxState;
  const g = fxState.bgCtx.createLinearGradient(0, 0, 0, h);
  if (fxState.settings.bg === 'gradient-sunset') {
    g.addColorStop(0, '#3730a3'); g.addColorStop(0.45, '#db2777');
    g.addColorStop(0.75, '#ea580c'); g.addColorStop(1, '#f59e0b');
  } else {
    g.addColorStop(0, '#64748b'); g.addColorStop(0.55, '#334155'); g.addColorStop(1, '#0f172a');
  }
  fxState.bgCtx.filter = 'none';
  fxState.bgCtx.globalCompositeOperation = 'source-over';
  fxState.bgCtx.fillStyle = g;
  fxState.bgCtx.fillRect(0, 0, w, h);
  try { fxState.bgImageData = fxState.bgCtx.getImageData(0, 0, w, h); } catch { fxState.bgImageData = null; }
  fxState.bgDirty = false;
}
function processFxFrame() {
  const src = els.fxSource;
  if (!src || src.readyState < 2 || !src.videoWidth || !src.videoHeight) return false;
  ensureFxCanvases();
  const d = fxDesiredSize(src.videoWidth, src.videoHeight);
  if (d.width !== fxState.width || d.height !== fxState.height) resizeFxCanvases(d.width, d.height);
  const { width: w, height: h } = fxState;
  const preset = FX_FILTER_PRESETS[fxState.settings.filter] || '';
  const bg = fxState.settings.bg;
  const out = fxState.outCtx;
  const tmp = fxState.tempCtx;
  out.globalCompositeOperation = 'source-over';
  if (bg === 'none') {
    out.filter = preset;
    out.drawImage(src, 0, 0, w, h);
    out.filter = 'none';
  } else if (bg === 'blur') {
    out.filter = 'blur(14px)' + (preset ? ' ' + preset : '');
    out.drawImage(src, 0, 0, w, h);
    out.filter = 'none';
    tmp.clearRect(0, 0, w, h);
    tmp.globalCompositeOperation = 'source-over';
    tmp.filter = preset;
    tmp.drawImage(src, 0, 0, w, h);
    tmp.filter = 'none';
    // Centered ellipse mask: sharp in the middle, feathered to transparent.
    tmp.globalCompositeOperation = 'destination-in';
    const cx = w * 0.5; const cy = h * 0.46; const rx = w * 0.34; const ry = h * 0.48;
    tmp.save();
    tmp.translate(cx, cy);
    tmp.scale(1, ry / rx);
    const grad = tmp.createRadialGradient(0, 0, 0, 0, 0, rx);
    grad.addColorStop(0, 'rgba(0,0,0,1)');
    grad.addColorStop(0.72, 'rgba(0,0,0,1)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    tmp.fillStyle = grad;
    tmp.fillRect(-rx, -rx, rx * 2, rx * 2);
    tmp.restore();
    tmp.globalCompositeOperation = 'source-over';
    out.drawImage(fxState.tempCanvas, 0, 0);
  } else {
    // Solid / gradient: chroma-key the temp frame against the key colour.
    // NOTE ordering: keying runs on UNFILTERED pixels and the preset filter
    // is applied to the composite below — filtering first would shift wall
    // colours away from the key colour and break replacement (e.g. a
    // grayscale-filtered green wall no longer matches a green key).
    tmp.clearRect(0, 0, w, h);
    tmp.globalCompositeOperation = 'source-over';
    tmp.filter = 'none';
    tmp.drawImage(src, 0, 0, w, h);
    const img = tmp.getImageData(0, 0, w, h);
    const data = img.data;
    const kr = fxState.settings.keyColor[0]; const kg = fxState.settings.keyColor[1]; const kb = fxState.settings.keyColor[2];
    const isSolid = bg === 'solid';
    let bgData = null;
    if (!isSolid) {
      if (fxState.bgDirty || !fxState.bgImageData) renderFxBgCanvas();
      bgData = fxState.bgImageData ? fxState.bgImageData.data : null;
    }
    const solidR = fxState.settings.bgColor[0]; const solidG = fxState.settings.bgColor[1]; const solidB = fxState.settings.bgColor[2];
    const th1sq = FX_KEY_TH1 * FX_KEY_TH1; const th2sq = FX_KEY_TH2 * FX_KEY_TH2;
    for (let i = 0; i < data.length; i += 4) {
      const sr = data[i]; const sg = data[i + 1]; const sb = data[i + 2];
      const dr = sr - kr; const dg = sg - kg; const db = sb - kb;
      const d2 = dr * dr + dg * dg + db * db;
      if (d2 >= th2sq) continue; // clearly foreground: keep
      let br; let bgc; let bb;
      if (isSolid) { br = solidR; bgc = solidG; bb = solidB; }
      else if (bgData) { br = bgData[i]; bgc = bgData[i + 1]; bb = bgData[i + 2]; }
      else { br = solidR; bgc = solidG; bb = solidB; }
      if (d2 < th1sq) {
        data[i] = br; data[i + 1] = bgc; data[i + 2] = bb; data[i + 3] = 255;
      } else {
        const mix = (FX_KEY_TH2 - Math.sqrt(d2)) / (FX_KEY_TH2 - FX_KEY_TH1); // band feather: ~100% bg at TH1, ~0% at TH2
        data[i] = br * mix + sr * (1 - mix);
        data[i + 1] = bgc * mix + sg * (1 - mix);
        data[i + 2] = bb * mix + sb * (1 - mix);
        data[i + 3] = 255;
      }
    }
    tmp.putImageData(img, 0, 0);
    out.filter = preset;
    out.drawImage(fxState.tempCanvas, 0, 0);
    out.filter = 'none';
  }
  return true;
}
function handleFxFrameError() {
  fxState.consecutiveErrors += 1;
  fxState.consecutiveSuccesses = 0;
  if (fxState.consecutiveErrors < 3 || !fxState.running) return;
  stopFxLoop();
  if (!fxState.errorNotified) {
    fxState.errorNotified = true;
    const msg = 'Video effects stopped because processing kept failing. Turn the effect off, or choose a different one.';
    setFxStatus(msg);
    announce(msg);
  }
  // Fail safe (see fxFailSafeAfterStrikes). If a reconcile is already in
  // flight it settles the published track; the loop stays stopped meanwhile.
  if (!fxState.applying) void fxFailSafeAfterStrikes();
}
async function fxFailSafeAfterStrikes() {
  const prevSettings = fxCloneSettings(fxState.settings);
  restoreFxSettings(fxNoneSettings());
  let ok = false;
  try { ok = await reconcileFxPublish(); } catch { ok = false; }
  if (ok) {
    fxState.appliedSettings = fxCloneSettings(fxState.settings);
    fxState.strikeRestartUsed = false;
    return;
  }
  // Replace-back-to-raw failed: the processed track is still the published
  // one and the loop is stopped, so its last frame would freeze on air.
  // Restore the effect and restart the loop once on that same processed
  // track (frames resume into the sender). A second strike-out (before 10
  // consecutive successes re-arm this) takes the give-up path below.
  restoreFxSettings(prevSettings);
  fxState.appliedSettings = fxCloneSettings(prevSettings);
  if (!fxState.strikeRestartUsed) {
    const src = getRawCameraTrack();
    if (src) {
      fxState.strikeRestartUsed = true;
      try { startFxLoop(src); return; } catch { /* fall through to give-up */ }
    }
  }
  // Give up: camera-off beats a frozen frame. The loop is stopped and the
  // processed track is stopped here, so this announcement happens once.
  restoreFxSettings(fxNoneSettings());
  fxState.appliedSettings = fxNoneSettings();
  stopFxLoop();
  teardownProcessedTrack();
  const lp = state.room && state.room.localParticipant;
  if (lp && localCameraEnabled()) {
    try { await lp.setCameraEnabled(false); } catch { /* already off */ }
  }
  syncControls();
  updateLocalPip();
  const msg = 'Video effects kept failing, so your camera was turned off instead of freezing. Turn your camera back on when ready.';
  setFxStatus(msg);
  announce(msg);
}
function fxRafLoop(ts) {
  if (!fxState.running) return;
  fxState.rafId = requestAnimationFrame(fxRafLoop);
  if (fxState.busy) return;
  if (ts - fxState.lastFrameAt < 33) return; // cap at ~30 fps
  if (fxState.lastProcessMs > 20) { fxState.lastProcessMs = 0; fxState.lastFrameAt = ts; return; } // slow frame: skip one tick
  fxState.lastFrameAt = ts;
  fxState.busy = true;
  const started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  try {
    if (processFxFrame()) noteFxFrameSuccess();
  } catch { handleFxFrameError(); }
  finally {
    fxState.busy = false;
    fxState.lastProcessMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - started;
  }
}
function startFxLoop(track) {
  ensureFxCanvases();
  if (track) { ensureFxSource(track); sizeFxForTrack(track); }
  if (!fxState.processedTrack || fxState.processedTrack.readyState !== 'live') {
    if (typeof fxState.outCanvas.captureStream !== 'function') throw new Error('canvas captureStream unavailable');
    const stream = fxState.outCanvas.captureStream(30);
    fxState.processedStream = stream;
    fxState.processedTrack = stream.getVideoTracks()[0] || null;
    try { if (fxState.processedTrack) fxState.processedTrack.contentHint = 'detail'; } catch { /* contentHint unsupported */ }
  }
  if (!fxState.running) {
    fxState.running = true;
    // NOTE: errorNotified is deliberately NOT reset here — it clears only
    // after >=10 consecutive successful frames (noteFxFrameSuccess), so
    // camera off/on cycles cannot re-announce the same failure.
    fxState.consecutiveErrors = 0;
    fxState.consecutiveSuccesses = 0;
    fxState.lastFrameAt = 0;
    fxState.lastProcessMs = 0;
    fxState.rafId = requestAnimationFrame(fxRafLoop);
  }
  try { if (processFxFrame()) noteFxFrameSuccess(); } catch { handleFxFrameError(); }
}
function stopFxLoop() {
  fxState.running = false;
  if (fxState.rafId !== null) { try { cancelAnimationFrame(fxState.rafId); } catch { /* noop */ } fxState.rafId = null; }
}
function teardownProcessedTrack() {
  stopFxLoop();
  if (fxState.processedTrack) { try { fxState.processedTrack.stop(); } catch { /* already stopped */ } }
  fxState.processedTrack = null;
  fxState.processedStream = null;
  fxState.publishedProcessed = false;
}
function readFxSettingsFromControls() {
  const filter = (els.fxFilter && FX_FILTER_PRESETS[els.fxFilter.value] !== undefined) ? els.fxFilter.value : 'none';
  const bg = (els.fxBg && FX_BG_VALUES.has(els.fxBg.value)) ? els.fxBg.value : 'none';
  fxState.settings = {
    filter,
    bg,
    keyColor: parseFxHexColor(els.fxKey ? els.fxKey.value : '', fxState.settings.keyColor),
    bgColor: parseFxHexColor(els.fxBgColor ? els.fxBgColor.value : '', fxState.settings.bgColor),
  };
  fxState.bgDirty = true;
}
function restoreFxSettings(s) {
  fxState.settings = fxCloneSettings(s);
  fxState.bgDirty = true;
  fxState.bgImageData = null;
  if (els.fxFilter) els.fxFilter.value = s.filter;
  if (els.fxBg) els.fxBg.value = s.bg;
  if (els.fxKey) els.fxKey.value = fxRgbToHex(s.keyColor);
  if (els.fxBgColor) els.fxBgColor.value = fxRgbToHex(s.bgColor);
  syncEffectsControls();
}
// Reconcile the published camera track / lobby preview with fxState.settings.
// Returns true on success. On failure the caller restores previous settings.
async function reconcileFxPublish() {
  const inRoom = !!state.room;
  if (fxIsActive()) {
    const src = getRawCameraTrack();
    if (!src) {
      stopFxLoop();
      if (!inRoom) attachLobbyPreview();
      return true; // effect pre-selected before any camera exists: applies when one appears
    }
    startFxLoop(src);
    if (!inRoom) { attachLobbyPreview(); return true; }
    if (!localCameraEnabled()) return true; // camera off in-call: engine ready, publishes on camera-on
    const pub = cameraPublication();
    if (!pub || !pub.track) return true;
    if (pub.track.mediaStreamTrack === fxState.processedTrack) { fxState.publishedProcessed = true; return true; }
    const swappedOutRaw = pub.track.mediaStreamTrack;
    try {
      await pub.track.replaceTrack(fxState.processedTrack, { userProvidedTrack: true });
      recordFxOwnedRawTrack(swappedOutRaw); // no-op for preview-owned tracks; fx-owned otherwise
      fxState.publishedProcessed = true;
      updateLocalPip();
      return true;
    } catch (err) {
      console.warn('LoopCall: replacing camera track with processed track failed', err && err.name);
      return false;
    }
  }
  // No effect: raw track should be published.
  stopFxLoop();
  const pub = cameraPublication();
  const camOn = inRoom && localCameraEnabled();
  const wasProcessed = !!(pub && pub.track && fxState.processedTrack && pub.track.mediaStreamTrack === fxState.processedTrack);
  if (camOn && wasProcessed) {
    const raw = getRawCameraTrack();
    const lp = state.room.localParticipant;
    try {
      if (raw) {
        await pub.track.replaceTrack(raw, { userProvidedTrack: true });
        clearFxOwnedRawTrack(raw); // raw is published again: leave/stopPreview ownership paths cover it
      } else {
        // Raw source is gone (e.g. processed-from-start join with no live
        // preview): unpublish the processed track without stopping it,
        // then let LiveKit acquire a fresh raw camera track.
        await lp.unpublishTrack(pub.track, false);
        await lp.setCameraEnabled(true);
        const fresh = cameraPublication();
        if (fresh && fresh.track && fresh.track.mediaStreamTrack) fxState.sourceTrack = fresh.track.mediaStreamTrack;
        fxState.ownedRawTrack = null; // any previously owned raw had already ended (that's why raw was null)
      }
    } catch (err) {
      console.warn('LoopCall: replacing processed track with raw track failed', err && err.name);
      return false;
    }
    fxState.publishedProcessed = false;
  }
  teardownProcessedTrack();
  if (!inRoom) attachLobbyPreview();
  else if (camOn) { const raw2 = getRawCameraTrack(); if (raw2) ensureFxSource(raw2); updateLocalPip(); }
  return true;
}
async function applyFxWithFallback(prevSettings) {
  if (fxState.applying) { fxState.pendingApply = true; return false; }
  fxState.applying = true;
  try {
    let ok = false;
    try { ok = await reconcileFxPublish(); } catch (err) { console.warn('LoopCall: video effect failed', err && err.name); }
    if (!ok) {
      restoreFxSettings(prevSettings);
      try { ok = await reconcileFxPublish(); } catch { ok = false; }
      if (!ok) {
        restoreFxSettings(fxNoneSettings());
        fxState.appliedSettings = fxNoneSettings();
        stopFxLoop();
        try { await reconcileFxPublish(); } catch { /* leave the currently published track as-is */ }
        const msg = 'That video effect could not be applied, so it was turned off.';
        setFxStatus(msg);
        announce(msg);
      } else {
        const msg = 'That video effect could not be applied — your previous setting was kept.';
        setFxStatus(msg);
        announce(msg);
      }
    }
    if (ok) {
      fxState.appliedSettings = fxCloneSettings(fxState.settings);
      if (fxIsActive()) setFxStatus(getRawCameraTrack() ? 'Video effect on.' : 'Effect selected — it will apply when your camera is on.');
      else setFxStatus('');
    }
    syncEffectsControls();
    return ok;
  } finally {
    fxState.applying = false;
    if (fxState.pendingApply) {
      fxState.pendingApply = false;
      const prev2 = fxCloneSettings(fxState.appliedSettings);
      readFxSettingsFromControls();
      void applyFxWithFallback(prev2);
    }
  }
}
function onFxControlChanged() {
  const prev = fxCloneSettings(fxState.appliedSettings);
  readFxSettingsFromControls();
  syncEffectsControls();
  void applyFxWithFallback(prev);
}
async function sampleFxBackground() {
  const track = getRawCameraTrack();
  if (!track) {
    const msg = 'Turn your camera on first, then sample your background.';
    setFxStatus(msg); announce(msg); return;
  }
  ensureFxCanvases();
  ensureFxSource(track);
  sizeFxForTrack(track);
  const src = els.fxSource;
  if (src && src.readyState < 2) {
    await Promise.race([
      new Promise((res) => { src.addEventListener('loadeddata', res, { once: true }); }),
      new Promise((res) => { setTimeout(res, 600); }),
    ]);
  }
  if (!src || src.readyState < 2 || !src.videoWidth || !src.videoHeight) {
    const msg = 'Camera preview is not ready yet — wait a moment and try sampling again.';
    setFxStatus(msg); announce(msg); return;
  }
  const w = fxState.width; const h = fxState.height;
  const tmp = fxState.tempCtx;
  tmp.globalCompositeOperation = 'source-over';
  tmp.filter = 'none';
  tmp.clearRect(0, 0, w, h);
  tmp.drawImage(src, 0, 0, w, h);
  const patch = Math.max(1, Math.min(16, w, h));
  const corners = [[0, 0], [w - patch, 0], [0, h - patch], [w - patch, h - patch]];
  let r = 0; let g = 0; let b = 0; let count = 0;
  for (const [x, y] of corners) {
    let data;
    try { data = tmp.getImageData(x, y, patch, patch).data; } catch { continue; }
    for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; count += 1; }
  }
  if (!count) {
    const msg = 'Couldn’t sample your background from the current frame.';
    setFxStatus(msg); announce(msg); return;
  }
  const key = [Math.round(r / count), Math.round(g / count), Math.round(b / count)];
  fxState.settings.keyColor = [...key];
  fxState.appliedSettings.keyColor = [...key];
  if (els.fxKey) els.fxKey.value = fxRgbToHex(key);
  const msg = 'Key colour sampled from the corners of your frame: ' + fxRgbToHex(key) + '.';
  setFxStatus(msg); announce(msg);
}
function fxPanelHadFocus() {
  try { return !!(els.effectsPanel && document.activeElement && els.effectsPanel.contains(document.activeElement)); } catch { return false; }
}
function moveEffectsPanelToLobby() {
  const hadFocus = fxPanelHadFocus();
  if (els.effectsPanel && els.effectsLobbySlot && els.effectsPanel.parentElement !== els.effectsLobbySlot) {
    els.effectsLobbySlot.appendChild(els.effectsPanel);
  }
  if (els.effectsPanel) els.effectsPanel.hidden = false;
  fxState.effectsOpen = false;
  syncEffectsControls();
  // appendChild drops focus to <body> if it was inside the panel; the
  // leave/landing flows focus their headings right after this, so this
  // only covers paths without a heading focus. No loop: focusing a
  // heading never re-enters this function.
  if (hadFocus && els.lobbyHeading && (!document.activeElement || document.activeElement === document.body)) {
    try { els.lobbyHeading.focus({ preventScroll: true }); } catch { /* noop */ }
  }
}
function moveEffectsPanelToCall() {
  const hadFocus = fxPanelHadFocus();
  if (els.effectsPanel && els.effectsDock && els.effectsPanel.parentElement !== els.effectsDock) {
    els.effectsDock.appendChild(els.effectsPanel);
  }
  if (els.effectsPanel) els.effectsPanel.hidden = !fxState.effectsOpen;
  if (hadFocus && (!document.activeElement || document.activeElement === document.body)) {
    const target = (els.btnEffects && !els.btnEffects.disabled) ? els.btnEffects : els.callHeading;
    if (target) { try { target.focus({ preventScroll: true }); } catch { /* noop */ } }
  }
}
function setEffectsOpen(open) {
  fxState.effectsOpen = !!open;
  if (els.effectsPanel) {
    const inDock = !!(els.effectsDock && els.effectsPanel.parentElement === els.effectsDock);
    els.effectsPanel.hidden = inDock ? !fxState.effectsOpen : false;
  }
  syncEffectsControls();
}
function syncEffectsControls() {
  if (!els.btnEffects) return;
  const open = !!fxState.effectsOpen;
  const active = fxIsActive();
  const cameraOffInCall = !!state.room && !localCameraEnabled();
  els.btnEffects.disabled = cameraOffInCall;
  if (cameraOffInCall) {
    els.btnEffects.title = 'Turn your camera on to use video effects';
    els.btnEffects.setAttribute('aria-label', 'Video effects (turn your camera on first)');
  } else {
    els.btnEffects.title = 'Video effects';
    els.btnEffects.setAttribute('aria-label', open ? 'Hide video effects' : (active ? 'Show video effects (effect on)' : 'Show video effects'));
  }
  els.btnEffects.setAttribute('aria-pressed', String(open));
  els.btnEffects.setAttribute('aria-expanded', String(open));
}
function resetFxUiForLeave() {
  stopFxLoop();
  teardownProcessedTrack();
  // Stop the fx-owned raw track (LiveKit-acquired, swapped out for the
  // processed track) — nothing else owns it. Preview-owned tracks are
  // never recorded here and remain stopPreview()'s to stop (leaveCall runs
  // stopPreview before this reset, which is why ownership is recorded at
  // swap-out time rather than re-derived here). Stopping an already-ended
  // track is a no-op.
  if (fxState.ownedRawTrack && fxState.ownedRawTrack !== fxState.processedTrack && !fxTrackIsPreviewOwned(fxState.ownedRawTrack)) {
    try { fxState.ownedRawTrack.stop(); } catch { /* already stopped */ }
  }
  fxState.ownedRawTrack = null;
  detachFxSourceVideo();
  restoreFxSettings(fxNoneSettings());
  fxState.appliedSettings = fxNoneSettings();
  fxState.consecutiveErrors = 0;
  fxState.consecutiveSuccesses = 0;
  fxState.strikeRestartUsed = false;
  fxState.errorNotified = false; // full leave/reset: new call, new latch
  setFxStatus('');
  moveEffectsPanelToLobby();
}
if (els.fxFilter) els.fxFilter.addEventListener('change', onFxControlChanged);
if (els.fxBg) els.fxBg.addEventListener('change', onFxControlChanged);
if (els.fxKey) els.fxKey.addEventListener('input', onFxControlChanged);
if (els.fxBgColor) els.fxBgColor.addEventListener('input', onFxControlChanged);
if (els.fxSample) els.fxSample.addEventListener('click', () => { void sampleFxBackground(); });
if (els.btnEffects) els.btnEffects.addEventListener('click', () => setEffectsOpen(!fxState.effectsOpen));
moveEffectsPanelToLobby();

// ---- connection status ----
function setConnStatus(text, kind) {
  els.connStatusText.textContent = text;
  els.connDot.className = 'conn-dot' + (kind ? ' ' + kind : '');
}

// ---- join call ----
async function publishLocalTracks(room, lk) {
  const Track = lk.Track; // lk is the module awaited in the join flow
  const lp = room.localParticipant;
  const livePreviewTracks = state.previewStream
    ? state.previewStream.getTracks().filter((t) => t.readyState === 'live')
    : [];
  if (livePreviewTracks.length > 0) {
    // NOTE: preview tracks are published sequentially on purpose. A
    // parallel (Promise.allSettled) variant was measured and rejected:
    // it delayed the other participant's first frame by ~1s in ~75% of
    // paired runs (Bob-sees-Alice median 1336ms vs 290ms sequential,
    // N=20 each, dynacast held constant) for a sub-ms publish saving on
    // loopback. See PR body experiment disclosure.
    for (const track of livePreviewTracks) {
      try {
        if (track.kind === 'video') {
          if (state.audioOnly) {
            // Don’t leave the camera running when joining audio-only.
            try { track.stop(); } catch { /* already stopped */ }
            stopFxLoop(); // Stage-8: nothing to process without a camera; effect re-applies if camera is turned on in-call
            continue;
          }
          if (fxIsActive()) {
            // Stage-8: publish the processed canvas track instead of the raw
            // preview track (the raw track feeds the hidden source video).
            // Inner try/catch so a processed-publish failure falls back to
            // raw below instead of the outer catch stopping the source track.
            let publishedProcessed = false;
            try {
              startFxLoop(track);
              if (fxState.processedTrack && fxState.processedTrack.readyState === 'live') {
                await lp.publishTrack(fxState.processedTrack, { source: Track.Source.Camera });
                fxState.publishedProcessed = true;
                publishedProcessed = true;
              }
            } catch (err) {
              console.warn('LoopCall: publishing processed video track failed', err && err.name);
            }
            if (publishedProcessed) continue;
          }
          await lp.publishTrack(track, { source: Track.Source.Camera });
          fxState.sourceTrack = track;
          ensureFxSource(track); // Stage-8: remember the raw track so effects can be enabled mid-call
        } else if (track.kind === 'audio') {
          await lp.publishTrack(track, { source: Track.Source.Microphone });
        }
      } catch (err) {
        // Stop the failed preview track before the fallbacks below acquire a
        // competing fresh track for the same device.
        try { track.stop(); } catch { /* already stopped */ }
        console.warn('LoopCall: publishing preview track failed', err && err.name);
      }
    }
    // Fill any requested device the preview didn’t publish (e.g. publish failed).
    if (!localMicEnabled()) {
      try { await lp.setMicrophoneEnabled(true); } catch { /* join listen-only */ }
    }
    if (!state.audioOnly && !localCameraEnabled()) {
      try { await lp.setCameraEnabled(true); } catch { /* degrade to audio-only */ }
    }
  } else if (state.audioOnly) {
    try { await lp.setMicrophoneEnabled(true); } catch { /* join listen-only */ }
  } else {
    try { await lp.setCameraEnabled(true); } catch { /* degrade to audio-only */ }
    try { await lp.setMicrophoneEnabled(true); } catch { /* join listen-only */ }
  }
  // Stage-8: if an effect is selected and the camera ended up published raw
  // (fresh getUserMedia via setCameraEnabled above, or a processed-publish
  // fallback), swap the sender to the processed track now.
  if (!state.audioOnly && fxIsActive() && localCameraEnabled()) {
    await applyFxWithFallback(fxCloneSettings(fxState.appliedSettings));
  }
}

async function connectToRoom(url, token, lk) {
  state.lk = lk;
  const { Room, RoomEvent, Track } = lk;
  showView('call');
  els.callHeading.focus({ preventScroll: true });
  els.callBanner.hidden = true;
  setConnStatus('Connecting…', '');
  syncControls();
  updateLocalPip();

  const room = new Room({ adaptiveStream: true, dynacast: true });
  state.room = room;

  room.on(RoomEvent.ParticipantConnected, (p) => {
    ensureTile(p);
    announce(participantDisplayName(p) + ' joined the call.');
  });
  room.on(RoomEvent.ParticipantDisconnected, (p) => {
    const name = participantDisplayName(p);
    removeTile(p);
    announce(name + ' left the call.');
  });
  room.on(RoomEvent.TrackSubscribed, (track, pub, p) => {
    if (p === room.localParticipant) return;
    attachTrackToTile(p, track, pub);
  });
  room.on(RoomEvent.TrackUnsubscribed, (track, pub, p) => {
    if (p === room.localParticipant) return;
    detachTrackFromTile(p, track, pub);
  });
  room.on(RoomEvent.TrackMuted, (pub, p) => {
    if (p === room.localParticipant) { updateLocalPip(); syncControls(); return; }
    const isShare = pub.source === Track.Source.ScreenShare;
    const tile = ensureTile(p, isShare);
    if (pub.kind === Track.Kind.Video) { tile.videoMuted = true; syncTileAvatar(tile); }
    updateMicIndicator(tile, p);
  });
  room.on(RoomEvent.TrackUnmuted, (pub, p) => {
    if (p === room.localParticipant) { updateLocalPip(); syncControls(); return; }
    const isShare = pub.source === Track.Source.ScreenShare;
    const tile = ensureTile(p, isShare);
    if (pub.kind === Track.Kind.Video) { tile.videoMuted = false; syncTileAvatar(tile); }
    updateMicIndicator(tile, p);
  });
  room.on(RoomEvent.DataReceived, (payload, participant) => {
    if (!participant || participant === room.localParticipant) return;
    handleDataReceived(payload, participant);
  });
  room.on(RoomEvent.LocalTrackPublished, (pub) => {
    updateLocalPip(); syncControls();
    if (pub && pub.source === Track.Source.ScreenShare) watchShareTrackEnded(pub);
  });
  room.on(RoomEvent.LocalTrackUnpublished, (pub) => {
    updateLocalPip(); syncControls();
    if (pub && pub.source === Track.Source.ScreenShare) syncShareControls();
  });
  room.on(RoomEvent.ConnectionStateChanged, (cs) => {
    const s = String(cs).toLowerCase();
    if (state.leaving || state.room !== room) return;
    // Check exact states first: 'disconnected'.includes('connected') is true,
    // so the disconnected check must come before any 'connected' substring test.
    if (s === 'disconnected') { setConnStatus('Disconnected', 'disconnected'); els.callBanner.hidden = false; }
    else if (s === 'connected') { setConnStatus('Connected', 'connected'); els.callBanner.hidden = true; }
    else if (s.includes('reconnect')) { setConnStatus('Reconnecting…', ''); }
    else if (s.includes('connecting')) { setConnStatus('Connecting…', ''); }
  });
  room.on(RoomEvent.Disconnected, () => {
    if (state.leaving || state.room !== room) return;
    setConnStatus('Disconnected', 'disconnected');
    // Keep tiles on screen (don’t blank the grid); reload rejoins with fresh token.
    els.callBanner.hidden = false;
    announce('Disconnected. Reload the page to rejoin.');
  });

  await room.connect(url, token);
  if (state.room !== room) return; // navigated away mid-connect
  // Preview is now owned by the call PiP; release the lobby element.
  els.lobbyPreview.srcObject = null;

  await publishLocalTracks(room, lk);
  if (state.room !== room) return;
  moveEffectsPanelToCall(); // Stage-8: single panel node now lives in the call dock (closed until toggled)
  setEffectsOpen(false);
  syncEffectsControls();

  // Reconcile participants/tracks that arrived during connect (idempotent).
  room.remoteParticipants.forEach((p) => {
    const tile = ensureTile(p);
    p.trackPublications.forEach((pub) => {
      if (pub.track && pub.isSubscribed) attachTrackToTile(p, pub.track, pub);
    });
    updateMicIndicator(tile, p);
  });

  setConnStatus('Connected', 'connected');
  syncControls();
  updateLocalPip();
  announce('Joined the call.');
}

$('#form-lobby').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (state.joining || state.room) return;
  hideError(els.lobbyJoinError);
  const name = trimName(els.lobbyName.value);
  const pin = els.lobbyPin.value.trim();
  state.name = name;
  state.pin = pin;
  state.audioOnly = els.audioOnly.checked;
  if (!ROOM_ID_RE.test(state.roomId)) {
    showError(els.lobbyJoinError, 'Room not found or PIN wrong — check the link/code and try again.');
    return;
  }
  state.joining = true;
  els.btnJoinCallText('Joining…');
  try {
    const payload = { roomId: state.roomId, name };
    if (pin) payload.pin = pin;
    // Fetch the join token and load LiveKit in parallel (the bundle may
    // already be in flight from Enable-media/intent preload). The token
    // promise is wrapped so a network failure stays distinguishable from
    // an import failure, which Promise.all would otherwise conflate.
    // Reuse the landing-Create token when room+name+PIN are unchanged
    // (skips a redundant POST /token mint); any change refetches as before.
    const ct = state.createdToken;
    const canReuse = !!ct && ct.roomId === state.roomId && ct.name === name && ct.pin === pin;
    let lk;
    let tokenResult;
    try {
      const tokenPromise = canReuse
        ? Promise.resolve({ res: { ok: true, status: 200 }, data: { url: ct.url, token: ct.token } })
        : postToken(payload).then(
            (r) => r,
            () => ({ res: null, data: null, networkError: true })
          );
      [lk, tokenResult] = await Promise.all([loadLiveKit(), tokenPromise]);
    } catch {
      // loadLiveKit has cleared its cached promise, so a retry re-imports.
      showError(els.lobbyJoinError, 'Couldn’t load the call components just now. Check your connection and try again.');
      return;
    }
    if (tokenResult.networkError) {
      showError(els.lobbyJoinError, 'Couldn’t join the call just now. Check your connection and try again.');
      return;
    }
    const { res, data } = tokenResult;
    if (res.status === 403) {
      showError(els.lobbyJoinError, 'Room not found or PIN wrong — check the link/code and try again.');
      return;
    }
    if (res.status === 429) {
      showError(els.lobbyJoinError, 'Too many attempts, try again later.');
      return;
    }
    if (!res.ok || !data || typeof data.url !== 'string' || typeof data.token !== 'string') {
      showError(els.lobbyJoinError, 'Couldn’t join the call just now. Check your connection and try again.');
      return;
    }
    try {
      await connectToRoom(data.url, data.token, lk);
    } catch (err) {
      console.warn('LoopCall: connect failed', err && err.name);
      // Tear down any half-connected room so it can’t keep publishing or
      // leave ghost tiles behind for the next join attempt.
      const failedRoom = state.room;
      state.room = null;
      state.createdToken = null; // consumed/failed token: a retry mints fresh
      if (failedRoom) {
        try { await failedRoom.disconnect(); } catch { /* already disconnected */ }
      }
      state.tiles.clear();
      state.shareTiles.clear();
      resetCallStage3Ui();
      els.videoGrid.replaceChildren();
      els.callBanner.hidden = true;
      showView('lobby');
      els.lobbyHeading.focus({ preventScroll: true });
      attachLobbyPreview();
      showError(els.lobbyJoinError, 'Couldn’t connect to the call. Check your connection and try again.');
    }
  } finally {
    state.joining = false;
    els.btnJoinCallText('Join call');
  }
});

// Helper kept tiny so the submit handler stays readable.
els.btnJoinCallText = (text) => {
  const btn = $('#btn-join-call');
  btn.textContent = text;
  btn.disabled = text !== 'Join call';
};

// ---- leave ----
async function leaveCall(navigateHome) {
  if (state.leaving) return;
  state.leaving = true;
  const room = state.room;
  // Stop local media tracks, then disconnect.
  try {
    const lp = room && room.localParticipant;
    if (lp && lp.getTrackPublications) {
      lp.getTrackPublications().forEach((pub) => {
        const mt = pub.track && pub.track.mediaStreamTrack;
        if (mt) { try { mt.stop(); } catch { /* noop */ } }
      });
    }
  } catch { /* noop */ }
  stopPreview();
  if (room) {
    try { await room.disconnect(); } catch { /* already disconnected */ }
  }
  state.room = null;
  state.tiles.clear();
  state.shareTiles.clear();
  resetCallStage3Ui();
  els.videoGrid.replaceChildren();
  els.callBanner.hidden = true;
  els.localPreview.srcObject = null;
  els.localPreview.hidden = false;
  els.localAvatar.hidden = true;
  state.pin = '';
  state.createdToken = null;
  state.joining = false;
  state.leaving = false;
  if (navigateHome) {
    history.pushState({}, '', '/');
    enterLanding();
    announce('You left the call.');
  } else {
    route();
  }
}

// Stop local/preview tracks on unload. No room.disconnect() here: a
// beforeunload handler can’t await one, and LiveKit disconnects on page
// leave via its own pagehide/beforeunload listeners.
window.addEventListener('beforeunload', () => {
  const lp = state.room && state.room.localParticipant;
  if (lp && lp.getTrackPublications) {
    lp.getTrackPublications().forEach((pub) => {
      const mt = pub.track && pub.track.mediaStreamTrack;
      if (mt) { try { mt.stop(); } catch { /* noop */ } }
    });
  }
  stopStreamTracks(state.previewStream);
  teardownProcessedTrack(); // Stage-8: cancel rAF + stop the canvas track (raw preview tracks stopped above)
});

// Copy-invite buttons (lobby + call header).
document.querySelectorAll('[data-copy-invite]').forEach((btn) => {
  btn.addEventListener('click', () => { void copyInvite(); });
});

// SPA navigation.
window.addEventListener('popstate', route);

// Headings receive focus on view change (programmatic route changes).
[els.landingHeading, els.invalidHeading, els.lobbyHeading, els.callHeading].forEach((h) => h.setAttribute('tabindex', '-1'));

// Stage-3 initial control state (share support, hand/chat badges).
resetCallStage3Ui();

route();
