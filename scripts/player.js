/**
 * @file scripts/player.js
 * @brief Player tile management, iframe communication, metadata, persistence.
 */
import { storageAdapter } from './storage.js';
import {
  videos,
  playerStates,
  suspendedPlayers,
  speedAdjustedPlayers,
  state,
  ALLOWED_ORIGIN,
  ALLOWED_ORIGIN_NOCOOKIE,
  ALLOWED_COMMANDS,
  DEFAULT_EMBED_SETTINGS,
  youtubeApiKey,
} from './state.js';
import { getTileIdForIframe, recordProbeEvent } from './live-probe.js';
import { icon } from './icons.js';

/**
 * Build an icon-only tile button with an accessible label.
 * @param {string} className
 * @param {string} iconName
 * @param {string} label
 * @returns {HTMLButtonElement}
 */
function makeTileButton(className, iconName, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.appendChild(icon(iconName, 'icon-sm'));
  return btn;
}

/**
 * Reflect a tile's sync group on its badge and flag.
 * @param {HTMLElement|null} tile
 * @param {string|null} groupId
 */
export function applySyncGroupUI(tile, groupId) {
  if (!tile) {
    return;
  }
  if (groupId) {
    tile.dataset.syncGroup = groupId;
  } else {
    delete tile.dataset.syncGroup;
  }
  const badge = tile.querySelector('.tile-sync-badge');
  if (badge) {
    badge.textContent = groupId ? `同期 ${groupId}` : '独立';
    badge.classList.toggle('no-sync', !groupId);
    badge.title = groupId
      ? `同期グループ ${groupId}（クリックで切替）`
      : '同期しない（クリックでグループに参加）';
  }
  const flag = tile.querySelector('.tile-flag-sync');
  if (flag) {
    flag.textContent = groupId || '';
  }
}

// Layout callbacks injected from main.js via initPlayer()
let _deps = {};

function getIframeOrigin(iframe) {
  try {
    const src = iframe?.src || iframe?.getAttribute('src') || '';
    if (src.includes('youtube-nocookie.com')) {
      return ALLOWED_ORIGIN_NOCOOKIE;
    }
  } catch (_) {
    // ignore
  }
  return ALLOWED_ORIGIN;
}

// ── Lazy-load infrastructure ──────────────────────────────────
const MAX_CONCURRENT_LOADS = 2;
const LOAD_STAGGER_MS = 300;
let _tileObserver = null;
const _loadQueue = [];
let _activeLoadCount = 0;

export function initPlayer(deps) {
  _deps = deps;
}

// ── Tile lazy-load ─────────────────────────────────────────

/**
 * Initialise IntersectionObserver for staggered iframe loading.
 * Call once at app startup before restoring videos.
 */
export function initTileObserver() {
  if (_tileObserver) {
    return;
  }
  _tileObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) {
          continue;
        }
        const tile = entry.target;
        const videoEntry = videos.find((v) => v.tile === tile);
        if (!videoEntry || videoEntry.iframeLoaded || _loadQueue.includes(videoEntry)) {
          continue;
        }
        _loadQueue.push(videoEntry);
        _processLoadQueue();
      }
    },
    { rootMargin: '50%' }
  );
}

function _processLoadQueue() {
  while (_loadQueue.length > 0 && _activeLoadCount < MAX_CONCURRENT_LOADS) {
    const entry = _loadQueue.shift();
    if (entry.iframeLoaded) {
      continue;
    }
    _activeLoadCount++;
    entry._pendingLoad = true;
    _loadTileIframe(entry);
  }
}

function _loadTileIframe(videoEntry) {
  const { iframe, id, tile } = videoEntry;
  recordProbeEvent('iframe-load-start', { tileId: id });
  iframe.src = buildEmbedUrl(id, {
    mute: 0,
    autoplay: videoEntry.autoPlay ? 1 : undefined,
    start: videoEntry.autoPlay ? videoEntry.pendingSeekTime : videoEntry.startSeconds,
  });
  initializeSyncForIframe(iframe);

  iframe.addEventListener(
    'load',
    () => {
      if (videoEntry._pendingLoad) {
        videoEntry._pendingLoad = false;
        _activeLoadCount--;
      }
      if (!videos.includes(videoEntry)) {
        setTimeout(_processLoadQueue, LOAD_STAGGER_MS);
        return;
      }
      videoEntry.iframeLoaded = true;
      const thumb = tile.querySelector('.tile-thumbnail');
      if (thumb) {
        thumb.classList.add('loaded');
      }
      _tileObserver?.unobserve(tile);
      recordProbeEvent('iframe-loaded', { tileId: id });
      _deps.onTileIframeLoaded?.(videoEntry);
      setTimeout(_processLoadQueue, LOAD_STAGGER_MS);
    },
    { once: true }
  );
}

/** Load the current video again with the present embed settings, keeping its position. */
export function reloadTileIframe(videoEntry) {
  const win = videoEntry.iframe?.contentWindow;
  const record = win ? playerStates.get(win) : null;
  videoEntry.iframe.src = buildEmbedUrl(videoEntry.id, {
    mute: 0,
    start: Number.isFinite(record?.time) ? record.time : undefined,
    autoplay: record?.state === 1 ? 1 : 0,
  });
  // The new document knows nothing of the old one: redo the handshake, volume and speed.
  initializeSyncForIframe(videoEntry.iframe);
  videoEntry.iframe.addEventListener(
    'load',
    () => {
      videoEntry.playerReady = false;
      _deps.onTileIframeLoaded?.(videoEntry);
    },
    { once: true }
  );
}

// ── URL / Embed ────────────────────────────────────────────

export { parseYouTubeId, parsePlaylistId } from './youtube-url.js';

export function buildEmbedUrl(videoId, options = {}) {
  const params = new URLSearchParams();
  params.set('enablejsapi', options.enablejsapi === 0 ? '0' : '1');
  params.set('origin', window.location.origin);
  params.set('widget_referrer', window.location.href);
  params.set(
    'playsinline',
    String(
      options.playsinline !== undefined ? options.playsinline : state.embedSettings.playsinline
    )
  );
  params.set(
    'modestbranding',
    String(
      options.modestbranding !== undefined
        ? options.modestbranding
        : state.embedSettings.modestbranding
    )
  );
  params.set('rel', String(options.rel !== undefined ? options.rel : state.embedSettings.rel));
  params.set(
    'controls',
    String(options.controls !== undefined ? options.controls : state.embedSettings.controls)
  );
  if (options.mute !== undefined) {
    params.set('mute', String(options.mute));
  }
  if (options.autoplay !== undefined) {
    params.set('autoplay', String(options.autoplay));
  }
  if (Number.isFinite(options.start)) {
    params.set('start', String(Math.max(0, Math.floor(options.start))));
  }
  const domain = state.embedSettings.noCookie ? 'www.youtube-nocookie.com' : 'www.youtube.com';
  return `https://${domain}/embed/${videoId}?${params.toString()}`;
}

export function sanitizeEmbedSettings(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    return { ...DEFAULT_EMBED_SETTINGS };
  }
  return {
    controls: candidate.controls ? 1 : 0,
    modestbranding: candidate.modestbranding ? 1 : 0,
    rel: candidate.rel ? 1 : 0,
    playsinline: candidate.playsinline ? 1 : 0,
    noCookie: candidate.noCookie ? 1 : 0,
  };
}

// ── iframe Communication ───────────────────────────────────

function sanitizeArgs(func, args) {
  if (!Array.isArray(args)) {
    return [];
  }
  if (func === 'setVolume') {
    const v = parseInt(args[0], 10);
    if (Number.isFinite(v)) {
      const clamped = Math.max(0, Math.min(100, v));
      return [clamped];
    }
    return [50];
  }
  if (func === 'seekTo') {
    const t = Number(args?.[0]);
    const seconds = Number.isFinite(t) ? Math.max(0, t) : 0;
    return [seconds, true];
  }
  if (func === 'setPlaybackRate') {
    const r = parseFloat(args[0]);
    if (Number.isFinite(r) && r >= 0.25 && r <= 2) {
      return [r];
    }
    return [1];
  }
  if (func === 'loadVideoById') {
    const id = String(args?.[0] || '');
    if (/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      return [id];
    }
    return [];
  }
  return [];
}

export function sendCommand(iframe, func, args = []) {
  if (!ALLOWED_COMMANDS.has(func)) {
    return;
  }
  const win = iframe.contentWindow;
  if (!win) {
    return;
  }
  const safeArgs = sanitizeArgs(func, args);
  const message = JSON.stringify({ event: 'command', func, args: safeArgs });
  win.postMessage(message, getIframeOrigin(iframe));
  recordProbeEvent('command', {
    tileId: getTileIdForIframe(iframe),
    func,
    args: safeArgs,
  });
  // Track seekTo for least-buffered leader mode
  if (func === 'seekTo') {
    const record = playerStates.get(win);
    if (record) {
      record.lastSeekAt = Date.now();
    }
  }
}

export function requestPlayerSnapshot(win) {
  try {
    const entry = videos.find((v) => v.iframe?.contentWindow === win);
    const origin = entry ? getIframeOrigin(entry.iframe) : ALLOWED_ORIGIN;
    win.postMessage(JSON.stringify({ event: 'listening' }), origin);
    const commands = [
      { event: 'command', func: 'getPlayerState', args: [] },
      { event: 'command', func: 'getCurrentTime', args: [] },
    ];
    commands.forEach((cmd) => win.postMessage(JSON.stringify(cmd), origin));
    recordProbeEvent('snapshot-request', {
      tileId: entry?.id || null,
      commandCount: commands.length,
    });
  } catch (_) {
    // ignore
  }
}

function initializeSyncForIframe(iframe) {
  const triggerSnapshot = () => {
    const win = iframe.contentWindow;
    if (win) {
      requestPlayerSnapshot(win);
    }
  };
  iframe.addEventListener('load', () => setTimeout(triggerSnapshot, 200), { once: true });
  setTimeout(triggerSnapshot, 600);
}

// ── Timestamp Extraction ──────────────────────────────────

const TIMESTAMP_RE = /(?:^|(?<=\s))(\d{1,2}:\d{2}(?::\d{2})?)(?=\s|$|[)\]」』】])/gm;

function parseTimestampToSeconds(str) {
  const parts = str.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) {
    return -1;
  }
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return -1;
}

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderDescriptionWithTimestamps(desc, videoId) {
  const container = document.createElement('div');
  container.className = 'info-description';

  const escaped = escapeHtml(desc);
  const html = escaped.replace(TIMESTAMP_RE, (match) => {
    const seconds = parseTimestampToSeconds(match);
    if (seconds < 0) {
      return match;
    }
    return `<span class="ts-link" data-seconds="${seconds}" data-video-id="${videoId}" title="${match} にジャンプ">${match}</span>`;
  });
  container.innerHTML = html;

  container.addEventListener('click', (e) => {
    const link = e.target.closest('.ts-link');
    if (!link) {
      return;
    }
    const seconds = Number(link.dataset.seconds);
    const entry = videos.find((v) => v.tile === container.closest('.tile'));
    if (entry?.iframe) {
      sendCommand(entry.iframe, 'seekTo', [seconds]);
    }
  });

  return container;
}

// ── Metadata ───────────────────────────────────────────────

function appendDescriptionHint(bodyEl, message) {
  const hint = document.createElement('div');
  hint.className = 'info-description-hint';
  hint.textContent = message;
  bodyEl.appendChild(hint);
}

async function fetchVideoDescription(videoId, bodyEl) {
  bodyEl.querySelector('.info-description')?.remove();
  bodyEl.querySelector('.info-description-hint')?.remove();
  if (!youtubeApiKey) {
    appendDescriptionHint(bodyEl, '概要の表示には YouTube Data API キーが必要です。');
    return false;
  }
  try {
    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${videoId}&key=${youtubeApiKey}`;
    const resp = await fetch(url);
    if (!resp.ok) {
      appendDescriptionHint(bodyEl, '概要の取得に失敗しました。API キーを確認してください。');
      return false;
    }
    const data = await resp.json();
    if (data.items && data.items[0]) {
      const desc = data.items[0].snippet.description || '';
      const descEl = renderDescriptionWithTimestamps(desc, videoId);
      bodyEl.appendChild(descEl);
      const entry = videos.find((v) => v.infoBodyEl === bodyEl && v.id === videoId);
      if (entry) {
        entry.metaDescription = desc;
      }
      return true;
    }
    appendDescriptionHint(bodyEl, '概要情報が見つかりませんでした。');
    return false;
  } catch (err) {
    console.warn('fetchVideoDescription failed:', err);
    appendDescriptionHint(bodyEl, '概要の取得中にエラーが発生しました。');
    return false;
  }
}

async function fetchVideoMeta(videoId, titleEl, bodyEl) {
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const resp = await fetch(url);
    if (!resp.ok) {
      bodyEl.textContent = 'メタデータ取得失敗';
      return;
    }
    const data = await resp.json();
    const entry = videos.find((v) => v.infoBodyEl === bodyEl && v.id === videoId);
    if (entry) {
      entry.meta = { title: data.title, author: data.author_name };
      if (entry.searchChannelBtn) {
        entry.searchChannelBtn.hidden = !data.author_name;
      }
      if (entry.infoHeaderEl && data.title) {
        entry.infoHeaderEl.setAttribute('aria-label', `${data.title} — 動画の情報`);
      }
    }
    titleEl.textContent = data.title || videoId;
    bodyEl.innerHTML = '';
    const channelDiv = document.createElement('div');
    channelDiv.className = 'info-channel';
    channelDiv.textContent = data.author_name || '';
    bodyEl.appendChild(channelDiv);

    // If Data API key is available, fetch description
    if (youtubeApiKey) {
      await fetchVideoDescription(videoId, bodyEl);
    } else {
      appendDescriptionHint(bodyEl, '概要の表示には YouTube Data API キーが必要です。');
    }
  } catch (err) {
    console.warn('fetchVideoMeta failed:', err);
    bodyEl.textContent = 'メタデータ取得失敗';
  }
}

export async function refreshDescriptionsForAllTiles() {
  if (!videos.length) {
    return;
  }
  await Promise.all(
    videos.map(async (video) => {
      if (video.infoBodyEl) {
        await fetchVideoDescription(video.id, video.infoBodyEl);
      }
    })
  );
}

// ── Queue Navigation ──────────────────────────────────────

function loadQueueItem(videoEntry) {
  const newVideoId = videoEntry.queue[videoEntry.queueIndex];
  const oldVideoId = videoEntry.id;
  const zoomWasOpen = !!videoEntry.zoomPanel;
  if (zoomWasOpen) {
    _deps.destroyZoomPanel?.(videoEntry);
  }
  setTileError(videoEntry, null);
  videoEntry.id = newVideoId;
  videoEntry.tile.dataset.videoId = newVideoId;
  videoEntry.iframe.title = `YouTube video ${newVideoId}`;
  if (zoomWasOpen) {
    _deps.toggleZoomPanel(videoEntry);
  }
  if (state.audioFocusTileId === videoEntry.tileId && oldVideoId !== newVideoId) {
    _deps.refreshAudioFocus?.(videoEntry);
  }

  const thumb = videoEntry.tile.querySelector('.tile-thumbnail');
  if (thumb) {
    thumb.style.backgroundImage = `url(https://img.youtube.com/vi/${newVideoId}/hqdefault.jpg)`;
  }

  sendCommand(videoEntry.iframe, 'loadVideoById', [newVideoId]);
  updateQueueUI(videoEntry);
  fetchVideoMeta(newVideoId, videoEntry.infoTitleEl, videoEntry.infoBodyEl);
  persistVideos();
}

function updateQueueUI(videoEntry) {
  const indicator = videoEntry.tile.querySelector('.queue-indicator');
  if (indicator && videoEntry.queue) {
    indicator.textContent = `${videoEntry.queueIndex + 1} / ${videoEntry.queue.length}`;
  }
  const prevBtn = videoEntry.tile.querySelector('.queue-prev-btn');
  const nextBtn = videoEntry.tile.querySelector('.queue-next-btn');
  if (prevBtn) {
    prevBtn.disabled = videoEntry.queueIndex <= 0;
  }
  if (nextBtn) {
    nextBtn.disabled = videoEntry.queueIndex >= videoEntry.queue.length - 1;
  }
  renderQueueList(videoEntry);
}

// Titles of queued videos, shared by all tiles.
const _queueTitles = new Map();

async function loadQueueTitle(videoId, titleEl) {
  if (!_queueTitles.has(videoId)) {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    _queueTitles.set(
      videoId,
      fetch(url)
        .then((resp) => (resp.ok ? resp.json() : null))
        .then((data) => data?.title || '')
        .catch(() => '')
    );
  }
  const title = await _queueTitles.get(videoId);
  if (title) {
    titleEl.textContent = title;
    titleEl.title = title;
  } else {
    // Allow another attempt the next time the list is drawn.
    _queueTitles.delete(videoId);
  }
}

/** Draw the queue inside the information panel. Titles load only while it is open. */
function renderQueueList(videoEntry) {
  const panel = videoEntry.tile.querySelector('.tile-info');
  if (!panel) {
    return;
  }
  const previous = panel.querySelector('.tile-queue');
  const scrollTop = previous?.querySelector('.tile-queue-list')?.scrollTop || 0;
  previous?.remove();
  if (!videoEntry.queue || videoEntry.queue.length < 2 || !panel.classList.contains('open')) {
    return;
  }
  const section = document.createElement('section');
  section.className = 'tile-queue';
  section.setAttribute('aria-label', 'キュー');
  const heading = document.createElement('h3');
  heading.className = 'tile-queue-title';
  heading.textContent = `キュー（${videoEntry.queue.length} 本）`;
  const list = document.createElement('ol');
  list.className = 'tile-queue-list';

  videoEntry.queue.forEach((videoId, index) => {
    const isCurrent = index === videoEntry.queueIndex;
    const row = document.createElement('li');
    row.className = 'tile-queue-row';
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'tile-queue-jump';
    if (isCurrent) {
      jump.setAttribute('aria-current', 'true');
    }
    const position = document.createElement('span');
    position.className = 'tile-queue-pos';
    position.textContent = String(index + 1);
    const title = document.createElement('span');
    title.className = 'tile-queue-name';
    title.textContent = videoId;
    jump.append(position, title);
    jump.addEventListener('click', () => {
      if (index !== videoEntry.queueIndex) {
        videoEntry.queueIndex = index;
        loadQueueItem(videoEntry);
        focusQueueRow(videoEntry, index);
      }
    });
    const up = makeTileButton('tile-queue-btn', 'chevron-up', '1 つ前へ');
    up.disabled = index === 0;
    up.addEventListener('click', () => moveQueueItem(videoEntry, index, index - 1));
    const down = makeTileButton('tile-queue-btn', 'chevron-down', '1 つ後へ');
    down.disabled = index === videoEntry.queue.length - 1;
    down.addEventListener('click', () => moveQueueItem(videoEntry, index, index + 1));
    const remove = makeTileButton('tile-queue-btn', 'x', 'キューから外す');
    remove.addEventListener('click', () => removeQueueItem(videoEntry, index));
    row.append(jump, up, down, remove);
    list.appendChild(row);
    void loadQueueTitle(videoId, title);
  });

  section.append(heading, list);
  panel.insertBefore(section, panel.firstChild);
  list.scrollTop = scrollTop;
}

/** The list is redrawn after each change, so put the focus back on the affected row. */
function focusQueueRow(videoEntry, index) {
  const rows = videoEntry.tile.querySelectorAll('.tile-queue-jump');
  (rows[Math.min(index, rows.length - 1)] || videoEntry.infoHeaderEl)?.focus({
    focusVisible: false,
  });
}

function moveQueueItem(videoEntry, from, to) {
  if (to < 0 || to >= videoEntry.queue.length) {
    return;
  }
  const current = videoEntry.queueIndex;
  const [moved] = videoEntry.queue.splice(from, 1);
  videoEntry.queue.splice(to, 0, moved);
  // Keep pointing at the video that is playing (neighbours swap places).
  if (current === from) {
    videoEntry.queueIndex = to;
  } else if (current === to) {
    videoEntry.queueIndex = from;
  }
  updateQueueUI(videoEntry);
  focusQueueRow(videoEntry, to);
  persistVideos();
}

function removeQueueItem(videoEntry, index) {
  const wasCurrent = index === videoEntry.queueIndex;
  videoEntry.queue.splice(index, 1);
  if (index < videoEntry.queueIndex) {
    videoEntry.queueIndex--;
  }
  videoEntry.queueIndex = Math.min(videoEntry.queueIndex, videoEntry.queue.length - 1);
  if (wasCurrent) {
    loadQueueItem(videoEntry);
  }
  updateQueueUI(videoEntry);
  if (videoEntry.queue.length < 2) {
    // One video left: this is an ordinary tile again.
    videoEntry.queue = null;
    videoEntry.queueIndex = 0;
    videoEntry.tile.querySelector('.tile-queue-bar')?.remove();
  }
  focusQueueRow(videoEntry, index);
  persistVideos();
}

// ── Playback errors ───────────────────────────────────────

const PLAYER_ERROR_TEXT = {
  2: '動画 ID が正しくありません。',
  5: 'プレーヤーでエラーが発生しました。',
  100: '動画が見つかりません。削除されたか、非公開になっています。',
  101: 'この動画は、YouTube の外での再生が許可されていません。',
  150: 'この動画は、YouTube の外での再生が許可されていません。',
};

function openOnYouTube(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  if (window.electronShell?.openExternal) {
    window.electronShell.openExternal(url);
  } else {
    window.open(
      url,
      `holosync-${videoId}`,
      'width=960,height=720,menubar=no,toolbar=no,location=no'
    );
  }
}

/**
 * Show why a tile cannot play and what can be done, or clear the message.
 * @param {object} videoEntry
 * @param {number|string|null} errorCode
 */
export function setTileError(videoEntry, errorCode) {
  const record = playerStates.get(videoEntry.iframe?.contentWindow);
  if (record && errorCode === null) {
    record.errorCode = null;
  }
  videoEntry.tile.querySelector('.tile-error')?.remove();
  videoEntry.tile.classList.toggle('has-error', errorCode !== null);
  if (errorCode === null) {
    return;
  }
  const box = document.createElement('div');
  box.className = 'tile-error';
  box.setAttribute('role', 'alert');
  const text = document.createElement('p');
  text.textContent =
    PLAYER_ERROR_TEXT[errorCode] || `動画を再生できませんでした（エラー ${errorCode}）。`;
  const actions = document.createElement('div');
  actions.className = 'tile-error-actions';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'tile-info-action-btn';
  open.append(icon('external', 'icon-sm'), 'YouTube で開く');
  open.addEventListener('click', () => openOnYouTube(videoEntry.id));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tile-info-action-btn';
  remove.append(icon('x', 'icon-sm'), 'タイルを削除');
  remove.addEventListener('click', () => requestRemoveTiles([videoEntry]));
  actions.append(open, remove);
  box.append(text, actions);
  videoEntry.tile.appendChild(box);
}

function ensureQueueControls(videoEntry) {
  if (
    !videoEntry.queue ||
    videoEntry.queue.length < 2 ||
    videoEntry.tile.querySelector('.tile-queue-bar')
  ) {
    return;
  }
  const queueBar = document.createElement('div');
  queueBar.className = 'tile-queue-bar';
  queueBar.setAttribute('role', 'group');
  queueBar.setAttribute('aria-label', 'キュー');

  const qPrevBtn = makeTileButton(
    'tile-action-btn queue-prev-btn',
    'skip-prev',
    'キューの前の動画'
  );
  qPrevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    queuePrev(videoEntry);
  });

  const qIndicator = document.createElement('span');
  qIndicator.className = 'queue-indicator';

  const qNextBtn = makeTileButton(
    'tile-action-btn queue-next-btn',
    'skip-next',
    'キューの次の動画'
  );
  qNextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    advanceQueue(videoEntry);
  });

  queueBar.append(qPrevBtn, qIndicator, qNextBtn);
  // The queue lives in the playback row; fall back to the tile if there is no bar.
  (videoEntry.controlBar?.row || videoEntry.tile).appendChild(queueBar);
  updateQueueUI(videoEntry);
}

export function appendToQueue(videoEntry, videoId) {
  if (!videoEntry || !/^[\w-]{11}$/.test(videoId)) {
    return false;
  }
  if (!videoEntry.queue) {
    videoEntry.queue = [videoEntry.id];
    videoEntry.queueIndex = 0;
  }
  videoEntry.queue.push(videoId);
  ensureQueueControls(videoEntry);
  updateQueueUI(videoEntry);
  persistVideos();
  return true;
}

export function advanceQueue(videoEntry) {
  if (!videoEntry.queue || videoEntry.queueIndex >= videoEntry.queue.length - 1) {
    return false;
  }
  videoEntry.queueIndex++;
  loadQueueItem(videoEntry);
  return true;
}

function queuePrev(videoEntry) {
  if (!videoEntry.queue || videoEntry.queueIndex <= 0) {
    return false;
  }
  videoEntry.queueIndex--;
  loadQueueItem(videoEntry);
  return true;
}

// ── Persistence ────────────────────────────────────────────

function serializeVideo(v) {
  return {
    id: v.id,
    tileId: v.tileId,
    syncGroupId: v.syncGroupId,
    offsetMs: v.offsetMs,
    cellCol: v.cellCol ?? null,
    cellRow: v.cellRow ?? null,
    tileWidth: v.tileWidth ?? null,
    tileHeight: v.tileHeight ?? null,
    zoomDiameter: v.zoomDiameter ?? null,
    zoomScale: v.zoomScale ?? null,
    zoomOriginX: v.zoomOriginX ?? null,
    zoomOriginY: v.zoomOriginY ?? null,
    zoomPanelX: v.zoomPanelX ?? null,
    zoomPanelY: v.zoomPanelY ?? null,
    zoomShape: v.zoomShape ?? null,
    zoomRadius: v.zoomRadius ?? null,
    queue: v.queue || null,
    queueIndex: v.queue ? v.queueIndex : undefined,
  };
}

/** Set a tile's offset and show it (stored in ms, shown in seconds). */
export function setTileOffset(v, offsetMs) {
  v.offsetMs = offsetMs;
  v.offsetInputEl.value = String(offsetMs / 1000);
}

export function persistVideos() {
  const data = videos.map(serializeVideo);
  storageAdapter.setItem('videos', data);
  // Save as lastSession for restore (only when non-empty)
  if (data.length > 0) {
    storageAdapter.setItem('lastSession', data);
  }
}

export function persistVolume(val) {
  storageAdapter.setItem('volume', val);
}

export function persistEmbedSettings() {
  storageAdapter.setItem('embedSettings', state.embedSettings);
}

// ── Tile Management ────────────────────────────────────────

export function createTile(videoId, options = {}) {
  const tile = document.createElement('div');
  tile.className = 'tile';
  tile.dataset.videoId = videoId;
  const tileId =
    typeof options.tileId === 'string' &&
    options.tileId &&
    !videos.some((v) => v.tileId === options.tileId)
      ? options.tileId
      : crypto.randomUUID();
  tile.dataset.tileId = tileId;

  const frameWrap = document.createElement('div');
  frameWrap.className = 'frame-wrap';

  // Thumbnail placeholder (visible until iframe loads)
  const thumbnail = document.createElement('div');
  thumbnail.className = 'tile-thumbnail';
  thumbnail.style.backgroundImage = `url(https://img.youtube.com/vi/${videoId}/hqdefault.jpg)`;

  const iframe = document.createElement('iframe');
  // src is set later by IntersectionObserver (_loadTileIframe)
  iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
  iframe.setAttribute('referrerpolicy', 'origin');
  iframe.setAttribute('allowfullscreen', '');
  iframe.title = `YouTube video ${videoId}`;

  const initialGroupId = options.syncGroupId ?? null;

  // Persistent flags: visible while the hover chrome is hidden.
  const flags = document.createElement('div');
  flags.className = 'tile-flags';
  flags.setAttribute('aria-hidden', 'true');
  const flagAudio = document.createElement('span');
  flagAudio.className = 'tile-flag tile-flag-audio';
  flagAudio.appendChild(icon('volume', 'icon-sm'));
  const flagSync = document.createElement('span');
  flagSync.className = 'tile-flag tile-flag-sync';
  const flagLive = document.createElement('span');
  flagLive.className = 'tile-flag tile-flag-live';
  flagLive.textContent = 'LIVE';
  const flagHold = document.createElement('span');
  flagHold.className = 'tile-flag tile-flag-hold';
  flagHold.hidden = true;
  flags.append(flagAudio, flagSync, flagLive, flagHold);

  // Top bar: tile management (order, sync group, offset, actions).
  const topbar = document.createElement('div');
  topbar.className = 'tile-topbar';

  const syncBadge = document.createElement('button');
  syncBadge.type = 'button';
  syncBadge.className = 'tile-sync-badge';

  const actions = document.createElement('div');
  actions.className = 'tile-actions';

  const zoomBtn = makeTileButton('tile-action-btn tile-zoom-btn', 'zoom', 'ズームビュー');
  zoomBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    _deps.toggleZoomPanel(videoEntry);
  });

  const audioBtn = makeTileButton(
    'tile-action-btn tile-audio-btn',
    'volume-off',
    'オーディオマスターに設定/解除'
  );
  audioBtn.setAttribute('aria-pressed', 'false');
  audioBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    _deps.setAudioFocus(videoEntry);
  });

  const focusBtn = makeTileButton(
    'tile-action-btn tile-focus-btn',
    'focus',
    'フォーカス表示（この動画を最大化）'
  );
  focusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_deps.toggleFocusMode) {
      _deps.toggleFocusMode(videoEntry.tileId);
    }
  });

  // Double-click on tile → focus mode (SP-021/F-11)
  tile.addEventListener('dblclick', (e) => {
    // Ignore double-click on action buttons, inputs, or info panels
    if (e.target.closest('.tile-topbar, .tile-info, .tile-resize-handle, .tile-control-bar')) {
      return;
    }
    if (_deps.toggleFocusMode) {
      _deps.toggleFocusMode(videoEntry.tileId);
    }
  });

  const removeBtn = makeTileButton('tile-action-btn tile-remove', 'x', 'この動画を削除');
  removeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    requestRemoveTiles([videoEntry]);
  });

  actions.append(focusBtn, audioBtn, zoomBtn, removeBtn);

  // Title doubles as the information toggle; it lives in the playback row.
  const infoHeader = document.createElement('button');
  infoHeader.type = 'button';
  infoHeader.className = 'tile-info-header';
  infoHeader.setAttribute('aria-expanded', 'false');
  infoHeader.title = '動画の情報を表示';
  const infoTitle = document.createElement('span');
  infoTitle.className = 'tile-info-title';
  infoTitle.textContent = videoId;
  const infoToggleIcon = document.createElement('span');
  infoToggleIcon.className = 'tile-info-toggle';
  infoToggleIcon.appendChild(icon('chevron-up', 'icon-sm'));
  infoHeader.append(infoTitle, infoToggleIcon);

  // Info panel (opens above the playback row)
  const infoPanel = document.createElement('div');
  infoPanel.className = 'tile-info';
  const infoPanelId = `tile-info-${tileId}`;
  infoPanel.id = infoPanelId;
  infoHeader.setAttribute('aria-controls', infoPanelId);
  const infoBody = document.createElement('div');
  infoBody.className = 'tile-info-body';
  infoBody.innerHTML = '<em>読み込み中…</em>';
  infoPanel.appendChild(infoBody);

  // Low-frequency actions stay in the information panel.
  const infoActions = document.createElement('div');
  infoActions.className = 'tile-info-actions';
  const searchChannelBtn = document.createElement('button');
  searchChannelBtn.type = 'button';
  searchChannelBtn.className = 'tile-info-action-btn tile-info-search-channel';
  searchChannelBtn.append(icon('search', 'icon-sm'), 'このチャンネルを検索');
  searchChannelBtn.hidden = true;
  searchChannelBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const author = videoEntry.meta?.author;
    if (author) {
      document.dispatchEvent(new CustomEvent('holosync:search', { detail: { query: author } }));
    }
  });
  const popoutLink = document.createElement('button');
  popoutLink.type = 'button';
  popoutLink.className = 'tile-info-action-btn';
  popoutLink.append(icon('external', 'icon-sm'), 'YouTube で開く');
  popoutLink.addEventListener('click', (event) => {
    event.stopPropagation();
    openOnYouTube(videoEntry.id);
  });
  infoActions.append(popoutLink, searchChannelBtn);
  infoPanel.appendChild(infoActions);

  infoHeader.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = infoPanel.classList.toggle('open');
    infoHeader.classList.toggle('info-open', isOpen);
    infoHeader.setAttribute('aria-expanded', String(isOpen));
    infoHeader.title = isOpen ? '動画の情報を閉じる' : '動画の情報を表示';
    renderQueueList(videoEntry);
  });

  // Offset control (Phase 3-3)
  const offsetControl = document.createElement('label');
  offsetControl.className = 'tile-offset-control';
  offsetControl.title = '同期グループ内でのずれ（秒）。正の値で先行、負の値で遅らせます。';
  const offsetInput = document.createElement('input');
  offsetInput.type = 'number';
  offsetInput.className = 'tile-offset-input';
  offsetInput.value = String((options.offsetMs ?? 0) / 1000);
  offsetInput.step = '0.1';
  offsetInput.placeholder = '0';
  offsetInput.setAttribute('aria-label', '同期のずれ（秒）');
  const offsetLabel = document.createElement('span');
  offsetLabel.className = 'tile-offset-label';
  offsetLabel.textContent = '秒';
  offsetControl.append(offsetInput, offsetLabel);

  // Drag handle (reorder in grid layouts, move in free layout)
  const dragHandle = document.createElement('div');
  dragHandle.className = 'tile-drag-handle';
  dragHandle.title = 'ドラッグで並び替え（フリー配置では移動）';
  dragHandle.appendChild(icon('grip', 'icon-sm'));

  const topbarSpacer = document.createElement('span');
  topbarSpacer.className = 'tile-topbar-spacer';
  topbar.append(dragHandle, syncBadge, offsetControl, topbarSpacer, actions);

  // Resize handle (free layout only)
  const resizeHandle = document.createElement('div');
  resizeHandle.className = 'tile-resize-handle';
  resizeHandle.title = 'ドラッグでサイズ変更';
  resizeHandle.appendChild(icon('resize', 'icon-sm'));

  // Size badge (shown during resize)
  const sizeBadge = document.createElement('div');
  sizeBadge.className = 'tile-size-badge';
  sizeBadge.style.display = 'none';

  frameWrap.append(thumbnail, iframe);
  tile.append(frameWrap, flags, topbar, infoPanel, resizeHandle, sizeBadge);
  applySyncGroupUI(tile, initialGroupId);

  _deps.gridEl.appendChild(tile);

  const videoEntry = {
    iframe,
    id: videoId,
    tileId,
    tile,
    syncGroupId: initialGroupId,
    offsetMs: options.offsetMs ?? 0,
    offsetInputEl: offsetInput,
    hold: null,
    meta: null,
    cellCol: options.cellCol ?? null,
    cellRow: options.cellRow ?? null,
    tileWidth: options.tileWidth ?? null,
    tileHeight: options.tileHeight ?? null,
    infoTitleEl: infoTitle,
    infoBodyEl: infoBody,
    infoHeaderEl: infoHeader,
    searchChannelBtn,
    metaDescription: '',
    lastHistorySavedAt: 0,
    lastHistorySavedPosition: 0,
    zoomDiameter: options.zoomDiameter ?? null,
    zoomScale: options.zoomScale ?? null,
    zoomOriginX: options.zoomOriginX ?? null,
    zoomOriginY: options.zoomOriginY ?? null,
    zoomPanelX: options.zoomPanelX ?? null,
    zoomPanelY: options.zoomPanelY ?? null,
    zoomShape: options.zoomShape ?? null,
    zoomRadius: options.zoomRadius ?? null,
    pendingSeekTime: options.currentTime ?? null,
    // Cues the player at a position; unlike a seek it does not start playback.
    startSeconds: options.startSeconds ?? undefined,
    playerReady: false,
    autoPlay: options.autoPlay === true,
    iframeLoaded: false,
    queue: options.queue || null,
    queueIndex: options.queueIndex ?? 0,
  };
  videos.splice(options.index ?? videos.length, 0, videoEntry);
  recordProbeEvent('tile-added', {
    tileId: videoId,
    tileCount: videos.length,
    syncGroupId: videoEntry.syncGroupId,
  });

  // Per-tile YouTube-style control bar (F-07)
  if (_deps.createTileControlBar) {
    _deps.createTileControlBar(videoEntry);
  } else {
    tile.appendChild(infoHeader);
  }

  _deps.syncTileOrderDom();

  ensureQueueControls(videoEntry);

  // Only apply persisted tile size in free/cell mode.
  if (state.cellModeEnabled && videoEntry.tileWidth && videoEntry.tileHeight) {
    tile.style.width = videoEntry.tileWidth + 'px';
    tile.style.height = videoEntry.tileHeight + 'px';
  }

  // Resize logic
  _deps.setupTileResize(tile, videoEntry, resizeHandle, sizeBadge);

  // Drag logic
  _deps.setupTileDrag(tile, videoEntry, dragHandle);

  offsetInput.addEventListener('change', () => {
    setTileOffset(videoEntry, Math.round((parseFloat(offsetInput.value) || 0) * 1000));
    persistVideos();
    _deps.onOffsetChanged?.(videoEntry);
  });

  // iframe src is loaded lazily by the IntersectionObserver
  if (_tileObserver) {
    _tileObserver.observe(tile);
  } else {
    // Fallback: no observer (e.g. tests), load immediately
    _loadTileIframe(videoEntry);
  }
  fetchVideoMeta(videoId, infoTitle, infoBody);
  if (!state.isRestoring) {
    persistVideos();
  }
  notifyTilesChanged();
  return videoEntry;
}

let _tilesChangedQueued = false;
/** Tell lists that mark videos as "added" to look again (once per batch). */
function notifyTilesChanged() {
  if (_tilesChangedQueued) {
    return;
  }
  _tilesChangedQueued = true;
  queueMicrotask(() => {
    _tilesChangedQueued = false;
    document.dispatchEvent(new CustomEvent('holosync:tiles-changed'));
  });
}

function removeVideo(videoId, tile, persist = true) {
  const idx = videos.findIndex((v) => v.tile === tile);
  if (idx === -1) {
    return;
  }
  const video = videos[idx];
  _tileObserver?.unobserve(tile);
  const qIdx = _loadQueue.indexOf(video);
  if (qIdx !== -1) {
    _loadQueue.splice(qIdx, 1);
  }
  if (video._pendingLoad) {
    video._pendingLoad = false;
    _activeLoadCount--;
    setTimeout(_processLoadQueue, LOAD_STAGGER_MS);
  }
  const win = video.iframe?.contentWindow;
  if (win) {
    playerStates.delete(win);
    suspendedPlayers.delete(win);
    speedAdjustedPlayers.delete(win);
  }
  if (state.audioFocusTileId === video.tileId) {
    _deps.clearAudioFocus?.();
  }
  if (video.tile.classList.contains('focus-target')) {
    _deps.toggleFocusMode?.(video.tileId);
  }
  // Tear down zoom loupe before tile is detached. Otherwise its setInterval
  // keeps running against a Window that has been GCed and its DOM node
  // (appended to document.body) leaks across the session.
  if (video.zoomPanel) {
    _deps.destroyZoomPanel?.(video);
  }
  _deps.destroyTileControlBar?.(video);
  video.iframe.src = '';
  tile.remove();
  videos.splice(idx, 1);
  recordProbeEvent('tile-removed', {
    tileId: videoId,
    tileCount: videos.length,
  });
  _deps.refreshTileStackOrder();
  notifyTilesChanged();
  if (persist) {
    persistVideos();
  }
}

/**
 * Capture what is needed to bring tiles back: order, queue, position and playback time.
 * @param {object[]} entries
 */
export function snapshotTiles(entries) {
  return entries
    .map((entry) => ({ entry, index: videos.indexOf(entry) }))
    .filter(({ index }) => index !== -1)
    .sort((a, b) => a.index - b.index)
    .map(({ entry, index }) => {
      const record = playerStates.get(entry.iframe?.contentWindow);
      const playing = record?.state === 1;
      const time = Number.isFinite(record?.time) ? record.time : undefined;
      return {
        id: entry.id,
        title: entry.meta?.title || entry.id,
        wasAudioMaster: state.audioFocusTileId === entry.tileId,
        options: {
          ...serializeVideo(entry),
          index,
          autoPlay: playing,
          currentTime: playing ? time : null,
          startSeconds: playing ? undefined : time,
        },
      };
    });
}

/**
 * Remove tiles on the user's request and hand over what is needed to undo it.
 * @param {object[]} entries
 */
export function requestRemoveTiles(entries) {
  const removed = snapshotTiles(entries);
  if (!removed.length) {
    return;
  }
  for (const entry of entries) {
    removeVideo(entry.id, entry.tile, false);
  }
  persistVideos();
  _deps.onTilesRemoved?.(removed);
}

export function clearAllTiles() {
  for (const video of [...videos]) {
    removeVideo(video.id, video.tile, false);
  }
}
