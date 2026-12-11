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
    els.lobbyPreview.srcObject = state.previewStream;
    els.lobbyPreviewWrap.classList.add('has-preview');
    els.lobbyPreviewEmpty.textContent = PREVIEW_EMPTY_DEFAULT;
  } else {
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
            continue;
          }
          await lp.publishTrack(track, { source: Track.Source.Camera });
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
