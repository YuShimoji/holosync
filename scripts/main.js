/**
 * @file scripts/main.js
 * @brief HoloSync Web App — UI orchestration, layout, event handling.
 */
import { storageAdapter } from './storage.js';
import { createController } from './zoom-loupe.js';
import {
  videos,
  playerStates,
  state,
  WATCH_HISTORY_CAPTURE_INTERVAL_MS,
  WATCH_HISTORY_MIN_PLAYED_SECONDS,
  ALLOWED_ORIGIN,
  ALLOWED_ORIGIN_NOCOOKIE,
  hasVideo,
  findVideoByWindow,
} from './state.js';
import {
  initPlayer,
  initTileObserver,
  sendCommand,
  requestPlayerSnapshot,
  refreshDescriptionsForAllTiles,
  persistVideos,
  persistVolume,
  createTile,
  sanitizeEmbedSettings,
  buildEmbedUrl,
  advanceQueue,
  appendToQueue,
  setTileError,
  requestRemoveTiles,
} from './player.js';
import {
  normalizePlayerInfoMessage,
  syncAll,
  startSyncLoop,
  setSyncCallbacks,
  isLikelyLive,
  refreshHolds,
  seekLinked,
  applyOffsetNow,
} from './sync.js';
import { initAlign } from './align.js';
import { initShare } from './share.js';
import { initSearch, initializeApiKey, loadPresets } from './search.js';
import {
  saveWatchHistoryEntry,
  loadWatchHistory,
  initHistory,
  getLastSession,
  loadSuggestions,
} from './history.js';
import {
  initUI,
  syncEmbedSettingsUI,
  initSidebarTabs,
  setSidebarCollapsed,
  setToolbarCollapsed,
  markStageReady,
  focusComposer,
  showToast,
} from './ui.js';
import { setIcon, setLabel } from './icons.js';
import { initDebugPanel } from './debug.js';
import { initElectron } from './electron.js';
import {
  initLayout,
  setupTileDrag,
  setupTileResize,
  syncTileOrderDom,
  refreshTileStackOrder,
  loadLayoutSettings,
  setLayout,
  setSyncGroupForAll,
} from './layout.js';
import { initInput } from './input.js';
import { initFeed } from './feed.js';
import { initChannel } from './channel.js';
import { initFitMode, isFocusModeActive, onVideosChanged, toggleFocusMode } from './fitmode.js';
import { initLiveProbe, recordProbeAction, recordProbeEvent } from './live-probe.js';
import {
  createTileControlBar,
  updateTileControlBar,
  destroyTileControlBar,
} from './tile-controls.js';

const gridEl = document.getElementById('grid');

const playPauseToggle = document.getElementById('playPauseToggle');
const playPauseIcon = document.getElementById('playPauseIcon');
const muteToggle = document.getElementById('muteToggle');
const muteIcon = document.getElementById('muteIcon');
const volumeAll = document.getElementById('volumeAll');
const volumeVal = document.getElementById('volumeVal');
const masterSeekBar = document.getElementById('masterSeekBar');
const masterSeekTime = document.getElementById('masterSeekTime');
const masterSeekDuration = document.getElementById('masterSeekDuration');

const zoomLoupeController = createController({
  buildEmbedUrl,
  persistVideos,
  playerStates,
  getPostMessageOrigin: () =>
    state.embedSettings.noCookie ? ALLOWED_ORIGIN_NOCOOKIE : ALLOWED_ORIGIN,
  requestPlayerSnapshot,
});

// Inject layout callbacks into player.js (function declarations are hoisted)
initPlayer({
  gridEl,
  syncTileOrderDom,
  setupTileResize,
  setupTileDrag,
  toggleZoomPanel,
  destroyZoomPanel: (videoEntry) => zoomLoupeController?.destroyZoomPanel(videoEntry),
  refreshTileStackOrder,
  setAudioFocus,
  refreshAudioFocus: (entry) => updateAudioFocus(entry),
  toggleFocusMode,
  onTileIframeLoaded: (entry) => applyTileDefaults(entry),
  onTilesRemoved: offerTileRestore,
  clearAudioFocus: () => setAudioFocus(null),
  createTileControlBar,
  destroyTileControlBar,
  onOffsetChanged: applyOffsetNow,
});

function trackPlayerState(win, info) {
  const record = playerStates.get(win) || {};
  const previousState = record.state;
  const nextTime = Number(info?.currentTime);
  if (Number.isFinite(nextTime)) {
    record.time = nextTime;
  }
  const nextState = Number(info?.playerState);
  if (Number.isFinite(nextState)) {
    record.state = nextState;
  }
  const nextDuration = Number(info?.duration);
  if (Number.isFinite(nextDuration) && nextDuration > 0) {
    record.duration = nextDuration;
  }
  const previousErrorCode = record.errorCode ?? null;
  if (info?.errorCode !== undefined && info.errorCode !== null) {
    record.errorCode = info.errorCode;
  }
  record.lastUpdate = Date.now();
  playerStates.set(win, record);

  const video = findVideoByWindow(win);
  if (!video) {
    return;
  }
  document.dispatchEvent(
    new CustomEvent('holosync:playback', {
      detail: { videoId: video.id, tileId: video.tileId, state: record.state },
    })
  );
  recordProbeEvent('player-state', {
    tileId: video.id,
    previousState,
    playerState: record.state ?? null,
    playerStateLabel:
      record.state === 1
        ? 'playing'
        : record.state === 2
          ? 'paused'
          : record.state === 3
            ? 'buffering'
            : record.state === 0
              ? 'ended'
              : record.state === 5
                ? 'cued'
                : record.state === -1
                  ? 'unstarted'
                  : 'unknown',
    currentTime: record.time ?? null,
    duration: record.duration ?? null,
    errorCode: record.errorCode ?? null,
  });

  // A player answers only once it accepts commands, so volume and speed sent earlier may be lost.
  if (!video.playerReady) {
    video.playerReady = true;
    applyTileDefaults(video);
  }

  if (record.state === 1 && record.errorCode !== undefined && record.errorCode !== null) {
    setTileError(video, null);
  } else if ((record.errorCode ?? null) !== previousErrorCode) {
    handlePlayerError(video, record.errorCode);
  }
  updatePlayPauseIcon();

  // Restore saved playback position from shared URL
  if (video.pendingSeekTime !== null && video.pendingSeekTime !== undefined) {
    const seekTime = video.pendingSeekTime;
    video.pendingSeekTime = null;
    sendCommand(video.iframe, 'seekTo', [seekTime, true]);
  }
  const now = Date.now();
  const currentTime = typeof record.time === 'number' ? record.time : 0;
  const hasPlayedEnough = currentTime >= WATCH_HISTORY_MIN_PLAYED_SECONDS;
  const enoughInterval = now - (video.lastHistorySavedAt || 0) >= WATCH_HISTORY_CAPTURE_INTERVAL_MS;
  const positionDelta =
    Math.abs(currentTime - (video.lastHistorySavedPosition || 0)) >=
    WATCH_HISTORY_MIN_PLAYED_SECONDS;

  const shouldCaptureByProgress = hasPlayedEnough && (enoughInterval || positionDelta);

  if ((record.state === 1 || typeof record.state !== 'number') && shouldCaptureByProgress) {
    video.lastHistorySavedAt = now;
    video.lastHistorySavedPosition = currentTime;
    saveWatchHistoryEntry(video, currentTime);
    return;
  }

  if (previousState === 1 && record.state !== 1 && hasPlayedEnough) {
    video.lastHistorySavedAt = now;
    video.lastHistorySavedPosition = currentTime;
    saveWatchHistoryEntry(video, currentTime);
  }

  // Auto-advance queue on video end
  if (previousState !== 0 && record.state === 0 && video.queue) {
    advanceQueue(video);
  }
}

/** A queue skips a video that cannot play; any other tile explains what happened. */
function handlePlayerError(video, errorCode) {
  const title = video.meta?.title || video.id;
  if (video.queue && advanceQueue(video)) {
    showToast(`「${title}」を再生できないため、キューの次の動画へ進みました。`, {
      kind: 'error',
      duration: 6000,
    });
    return;
  }
  setTileError(video, errorCode);
}

function updatePlayPauseIcon() {
  const anyPlaying = videos.some((v) => {
    const rec = playerStates.get(v.iframe?.contentWindow);
    return rec && rec.state === 1;
  });
  setIcon(playPauseIcon, anyPlaying ? 'pause' : 'play');
  playPauseToggle.classList.toggle('active', anyPlaying);
  setLabel(playPauseToggle, anyPlaying ? 'すべて一時停止 (Space)' : 'すべて再生 (Space)');
}

function updateMuteIcon() {
  const muted = state.allMuted;
  setIcon(muteIcon, muted ? 'volume-off' : 'volume');
  muteToggle.classList.toggle('active', muted);
  muteToggle.setAttribute('aria-pressed', String(muted));
  setLabel(muteToggle, muted ? 'ミュート解除 (U)' : 'すべてミュート (M)');
}

function playAll() {
  const pausedCount = videos.filter((v) => {
    const rec = playerStates.get(v.iframe?.contentWindow);
    return rec?.state === 2 || rec?.state === 0;
  }).length;
  recordProbeAction(pausedCount > 0 ? 'resume-all' : 'play-all', {
    tileCount: videos.length,
    pausedCount,
  });
  refreshHolds();
  videos
    .filter((v) => v.hold !== 'before' && v.hold !== 'after')
    .forEach((v) => sendCommand(v.iframe, 'playVideo'));
}

function pauseAll() {
  recordProbeAction('pause-all', { tileCount: videos.length });
  videos.forEach((v) => sendCommand(v.iframe, 'pauseVideo'));
}

const DUCKING_RATIO = 0.2;

// Mute is a layer over the audio mode: the master and the volume stay as they
// were, and tiles added or recovered meanwhile stay silent too.
function muteAll() {
  recordProbeAction('mute-all', { tileCount: videos.length });
  state.allMuted = true;
  applyAudioFocus();
  updateMuteIcon();
}

function unmuteAll() {
  recordProbeAction('unmute-all', { tileCount: videos.length });
  state.allMuted = false;
  applyAudioFocus();
  updateMuteIcon();
}

function setSpeedAll(rate) {
  state.playbackRate = rate;
  recordProbeAction('speed-all', { tileCount: videos.length, rate });
  videos.forEach((v) => sendCommand(v.iframe, 'setPlaybackRate', [rate]));
}

function setVolumeAll(val) {
  recordProbeAction('volume-all', { tileCount: videos.length, volume: val });
  const masterTileId = state.audioFocusTileId;
  for (const v of videos) {
    if (state.audioMode === 'ducking' && masterTileId && v.tileId !== masterTileId) {
      sendCommand(v.iframe, 'setVolume', [Math.round(val * DUCKING_RATIO)]);
    } else {
      sendCommand(v.iframe, 'setVolume', [val]);
    }
  }
}

const syncAllBtn = document.getElementById('syncAll');
const speedAllSelect = document.getElementById('speedAll');
const audioModeSelect = document.getElementById('audioModeSelect');

playPauseToggle.addEventListener('click', () => {
  const anyPlaying = videos.some((v) => {
    const rec = playerStates.get(v.iframe?.contentWindow);
    return rec && rec.state === 1;
  });
  if (anyPlaying) {
    pauseAll();
  } else {
    playAll();
  }
});

muteToggle.addEventListener('click', () => {
  if (state.allMuted) {
    unmuteAll();
  } else {
    muteAll();
  }
});

syncAllBtn.addEventListener('click', syncNow);

speedAllSelect.addEventListener('change', (e) => {
  const rate = parseFloat(e.target.value);
  if (Number.isFinite(rate)) {
    setSpeedAll(rate);
  }
});

audioModeSelect.addEventListener('change', (e) => {
  state.audioMode = e.target.value;
  storageAdapter.setItem('audioMode', state.audioMode);
  applyAudioFocus();
});

volumeAll.addEventListener('input', (e) => {
  const val = parseInt(e.target.value, 10);
  volumeVal.textContent = String(val);
  setVolumeAll(val);
  persistVolume(val);
  if (state.allMuted && val > 0) {
    // Turning the volume up is a request to hear something.
    unmuteAll();
  }
});

function groupAllTiles(groupId) {
  setSyncGroupForAll(groupId);
  showToast(
    groupId
      ? `${videos.length} 本を同期グループ ${groupId} に入れました。`
      : 'すべてのタイルを独立にしました。',
    { key: 'sync' }
  );
  if (groupId) {
    syncAll();
  }
}

/** Sync now, and say why when there was nothing to align. */
function syncNow() {
  if (state.alignMode) {
    return;
  }
  const { grouped, aligned } = syncAll();
  if (videos.length < 2) {
    showToast('同期するには、動画が 2 本以上必要です。', { key: 'sync' });
  } else if (grouped === 0) {
    showToast('同期グループが未設定です。', {
      key: 'sync',
      duration: 8000,
      actionLabel: 'すべて同期する',
      onAction: () => groupAllTiles('A'),
    });
  } else if (aligned === 0) {
    showToast('再生中の動画が 2 本未満のため、そろえられませんでした。', { key: 'sync' });
  } else {
    showToast(`${aligned} 本をそろえました。`, { key: 'sync', duration: 1800 });
  }
}

/** Offer to bring removed tiles back with their position, queue and playback time. */
function offerTileRestore(removed) {
  onVideosChanged();
  const message =
    removed.length === 1
      ? `「${removed[0].title}」を削除しました。`
      : `${removed.length} 本の動画を削除しました。`;
  showToast(message, {
    duration: 8000,
    actionLabel: '元に戻す',
    onAction: () => {
      state.isRestoring = true;
      let master = null;
      for (const { id, options, wasAudioMaster } of removed) {
        const entry = createTile(id, {
          ...options,
          index: Math.min(options.index, videos.length),
        });
        master = wasAudioMaster ? entry : master;
      }
      state.isRestoring = false;
      persistVideos();
      if (master && !state.audioFocusTileId) {
        updateAudioFocus(master);
      }
      onVideosChanged();
    },
  });
}

const syncAllTilesBtn = document.getElementById('groupAllBtn');
const ungroupAllBtn = document.getElementById('ungroupAllBtn');
const removeAllBtn = document.getElementById('removeAllBtn');
syncAllTilesBtn.addEventListener('click', () => groupAllTiles('A'));
ungroupAllBtn.addEventListener('click', () => groupAllTiles(null));
removeAllBtn.addEventListener('click', () => requestRemoveTiles([...videos]));
document.addEventListener('holosync:tiles-changed', () => {
  syncAllTilesBtn.disabled = videos.length < 2;
  ungroupAllBtn.disabled = videos.length === 0;
  removeAllBtn.disabled = videos.length === 0;
  updatePlayPauseIcon();
});

async function initializeApp() {
  try {
    // Theme is restored by ui.js (and pre-applied in index.html to avoid a flash).
    const storedEmbedSettings = await storageAdapter.getItem('embedSettings');
    if (storedEmbedSettings) {
      state.embedSettings = sanitizeEmbedSettings(storedEmbedSettings);
    }
    syncEmbedSettingsUI();

    // Restore audio mode
    const storedAudioMode = await storageAdapter.getItem('audioMode');
    if (storedAudioMode && ['normal', 'solo', 'ducking'].includes(storedAudioMode)) {
      state.audioMode = storedAudioMode;
      audioModeSelect.value = storedAudioMode;
    }

    // Priority 1: Check for Deep Link session (session param)
    const sharedSession = storageAdapter.parseShareUrl();
    if (sharedSession) {
      state.isRestoring = true;

      if (sharedSession.embedSettings) {
        state.embedSettings = sanitizeEmbedSettings(sharedSession.embedSettings);
        syncEmbedSettingsUI();
      }

      // Restore Settings
      if (sharedSession.volume !== undefined) {
        const vol = parseInt(sharedSession.volume, 10);
        if (Number.isFinite(vol)) {
          volumeAll.value = String(vol);
          volumeVal.textContent = String(vol);
          setVolumeAll(vol);
        }
      }

      if (sharedSession.speed !== undefined) {
        const rate = parseFloat(sharedSession.speed);
        if (Number.isFinite(rate)) {
          speedAllSelect.value = String(rate);
          setSpeedAll(rate);
        }
      }

      if (sharedSession.layout) {
        setLayout(sharedSession.layout);
      }

      if (sharedSession.gap !== undefined) {
        const gap = parseInt(sharedSession.gap, 10);
        if (Number.isFinite(gap)) {
          state.cellGap = gap;
          gridEl.style.gap = `${gap}px`;
          const gridGapInput = document.getElementById('gridGap');
          const gridGapVal = document.getElementById('gridGapVal');
          if (gridGapInput) {
            gridGapInput.value = String(gap);
          }
          if (gridGapVal) {
            gridGapVal.textContent = String(gap);
          }
        }
      }

      // Restore Videos
      (sharedSession.videos || []).forEach((v) => {
        createTile(v.id, v);
      });

      state.isRestoring = false;
      return;
    }

    // Legacy links use individual URL parameters even when local storage is available.
    const legacyVideos = storageAdapter.getUrlParameter('videos');
    if (legacyVideos?.length) {
      state.isRestoring = true;
      for (const id of legacyVideos) {
        if (!hasVideo(id)) {
          createTile(id);
        }
      }
      state.isRestoring = false;
      const legacyVolume = storageAdapter.getUrlParameter('volume');
      if (legacyVolume !== null) {
        volumeAll.value = String(legacyVolume);
        volumeVal.textContent = String(legacyVolume);
        setVolumeAll(legacyVolume);
      }
      return;
    }

    // Priority 2: Storage Fallback
    const storedVideos = await storageAdapter.getItem('videos');
    const storedVolume = await storageAdapter.getItem('volume');
    const urlPreset = storageAdapter.getUrlParameter('preset');

    const vol = parseInt(storedVolume, 10);
    if (!Number.isNaN(vol)) {
      volumeAll.value = String(vol);
      volumeVal.textContent = String(vol);
    }
    state.isRestoring = true;
    const normalizedVideos = [];
    let tileIdsChanged = false;
    (storedVideos || []).forEach((entry) => {
      const vid = typeof entry === 'string' ? entry : entry?.id;
      const opts = typeof entry === 'object' && entry ? entry : {};
      if (typeof vid === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        createTile(vid, {
          tileId: opts.tileId ?? null,
          syncGroupId: opts.syncGroupId ?? null,
          offsetMs: opts.offsetMs ?? 0,
          cellCol: opts.cellCol ?? null,
          cellRow: opts.cellRow ?? null,
          tileWidth: opts.tileWidth ?? null,
          tileHeight: opts.tileHeight ?? null,
          zoomDiameter: opts.zoomDiameter ?? null,
          zoomScale: opts.zoomScale ?? null,
          zoomOriginX: opts.zoomOriginX ?? null,
          zoomOriginY: opts.zoomOriginY ?? null,
          zoomPanelX: opts.zoomPanelX ?? null,
          zoomPanelY: opts.zoomPanelY ?? null,
          zoomShape: opts.zoomShape ?? null,
          zoomRadius: opts.zoomRadius ?? null,
          queue: opts.queue ?? null,
          queueIndex: opts.queueIndex ?? 0,
        });
        const tileId = videos[videos.length - 1].tileId;
        normalizedVideos.push({ ...opts, id: vid, tileId });
        tileIdsChanged ||= opts.tileId !== tileId;
      } else {
        normalizedVideos.push(entry);
      }
    });
    state.isRestoring = false;
    if (tileIdsChanged) {
      await storageAdapter.setItem('videos', normalizedVideos);
    }
    if (!Number.isNaN(vol)) {
      setVolumeAll(vol);
    }

    // If preset from URL, load it
    if (urlPreset && Array.isArray(urlPreset)) {
      urlPreset.forEach((vid) => {
        if (!hasVideo(vid)) {
          createTile(vid);
        }
      });
    }
    await restoreTileSelections();
  } catch (error) {
    console.warn('Failed to restore from storage:', error);
  }

  // Phase 1-C: Session restore banner
  if (videos.length === 0) {
    try {
      const lastSession = await getLastSession();
      if (lastSession.length > 0) {
        const banner = document.getElementById('sessionRestoreBanner');
        const restoreBtn = document.getElementById('restoreSessionBtn');
        const dismissBtn = document.getElementById('dismissRestoreBtn');
        if (banner) {
          banner.hidden = false;
          restoreBtn?.addEventListener(
            'click',
            () => {
              state.isRestoring = true;
              lastSession.forEach((entry) => {
                const vid = typeof entry === 'string' ? entry : entry?.id;
                if (typeof vid === 'string') {
                  createTile(vid, typeof entry === 'object' ? entry : undefined);
                }
              });
              state.isRestoring = false;
              persistVideos();
              restoreTileSelections();
              banner.hidden = true;
            },
            { once: true }
          );
          dismissBtn?.addEventListener(
            'click',
            () => {
              banner.hidden = true;
            },
            { once: true }
          );
        }
      }
    } catch (_) {
      // ignore
    }
  }
}

initShare();
initSearch({ createTile, refreshDescriptions: refreshDescriptionsForAllTiles });
/** Put a query into the add composer and run its search. */
function searchInComposer(query) {
  const urlAddInput = document.getElementById('urlAddInput');
  if (!urlAddInput || !query) {
    return;
  }
  urlAddInput.value = query;
  focusComposer();
  urlAddInput.dispatchEvent(new Event('input', { bubbles: true }));
}
document.addEventListener('holosync:search', (e) => searchInComposer(e.detail?.query));

initHistory({ createTile, onSearchChannel: searchInComposer });
/**
 * Append a video to a tile's queue: the given tile, else the audio master, else the first tile.
 * @returns {boolean}
 */
function queueVideo(videoId, targetTileId = null) {
  const target =
    (targetTileId && videos.find((video) => video.tileId === targetTileId)) ||
    videos.find((video) => video.tileId === state.audioFocusTileId) ||
    videos[0];
  return Boolean(target && appendToQueue(target, videoId));
}

initInput();
initFeed({ createTile, hasVideo, queueVideo });
initUI({ playAll, pauseAll, muteAll, unmuteAll, syncNow });
initDebugPanel();
initLiveProbe();
initElectron();
initTileObserver();
initializeApp()
  .then(async () => {
    markStageReady();
    if (!window.electronTransfer) {
      return;
    }
    const receive = (transfer) => {
      if (transfer.action === 'queue') {
        if (videos.length === 0) {
          showToast('キューの追加先になる動画がありません。先に動画を追加してください。', {
            kind: 'error',
          });
        } else if (queueVideo(transfer.videoId, transfer.targetTileId)) {
          showToast('キューに追加しました。');
        } else {
          showToast('キューに追加できませんでした。', { kind: 'error' });
        }
      } else {
        createTile(transfer.videoId, {
          currentTime: transfer.startSeconds || null,
          autoPlay: true,
        });
      }
    };
    window.electronTransfer.onIncoming(receive);
    for (const transfer of await window.electronTransfer.ready()) {
      receive(transfer);
    }
  })
  .catch((error) => console.warn('Transfer initialization failed:', error));
initializeApiKey(refreshDescriptionsForAllTiles);
loadPresets();
loadWatchHistory();
loadSuggestions();
initChannel();
initFitMode({ setSidebarCollapsed, setToolbarCollapsed });
initSidebarTabs();

window.addEventListener('message', (event) => {
  try {
    if (event.origin !== ALLOWED_ORIGIN && event.origin !== ALLOWED_ORIGIN_NOCOOKIE) {
      return;
    }
    let payload = event.data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch (_) {
        return;
      }
    }
    if (!payload || typeof payload !== 'object') {
      return;
    }
    const normalizedInfo = normalizePlayerInfoMessage(payload);
    if (!normalizedInfo) {
      return;
    }
    const sourceWin = /** @type {Window} */ (event.source);
    trackPlayerState(sourceWin, normalizedInfo);
  } catch (_) {
    // ignore
  }
});

setSyncCallbacks({ onRecovery: () => applyAudioFocus() });
startSyncLoop();
initAlign();

// ========== Master Seekbar ==========

function formatTime(seconds) {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

let _seekDragging = false;

/** The tile the master seek bar follows; a tile waiting for its start is the last choice. */
function getSeekReference() {
  const candidates = videos.filter((v) => {
    const rec = v.iframeLoaded && playerStates.get(v.iframe?.contentWindow);
    return rec && typeof rec.duration === 'number' && rec.duration > 0;
  });
  return candidates.find((v) => !v.hold) || candidates[0] || null;
}

function getLeaderRecord() {
  return playerStates.get(getSeekReference()?.iframe.contentWindow) || null;
}

// Seekbar/tile-control bar updates run at ~5Hz (200ms) instead of 60fps.
// playerStates only update when YouTube reports them (~1Hz), so 60fps is wasted
// work that monopolizes the main thread and starves mouse-event handling
// (notably the edge-reveal mousemove handler) on long-running sessions.
const SEEKBAR_UPDATE_INTERVAL_MS = 200;
let _seekbarRafScheduled = false;
function scheduleSeekbarUpdate() {
  if (_seekbarRafScheduled) {
    return;
  }
  _seekbarRafScheduled = true;
  setTimeout(() => {
    _seekbarRafScheduled = false;
    requestAnimationFrame(updateMasterSeekbar);
  }, SEEKBAR_UPDATE_INTERVAL_MS);
}

function updateMasterSeekbar() {
  // Bail out cheaply when the window is hidden — the OS already throttles us,
  // but we don't need to thrash the DOM either.
  if (document.hidden) {
    scheduleSeekbarUpdate();
    return;
  }
  if (_seekDragging) {
    scheduleSeekbarUpdate();
    return;
  }
  const rec = getLeaderRecord();
  if (rec && typeof rec.time === 'number') {
    if (isLikelyLive(rec)) {
      if (masterSeekBar.max !== '1') {
        masterSeekBar.max = '1';
        masterSeekBar.value = '1';
        masterSeekBar.disabled = true;
      }
      if (masterSeekTime.textContent !== 'LIVE') {
        masterSeekTime.textContent = 'LIVE';
        masterSeekDuration.textContent = '';
      }
    } else {
      const nextMax = String(rec.duration);
      const nextVal = String(rec.time);
      if (masterSeekBar.disabled) {
        masterSeekBar.disabled = false;
      }
      if (masterSeekBar.max !== nextMax) {
        masterSeekBar.max = nextMax;
      }
      if (masterSeekBar.value !== nextVal) {
        masterSeekBar.value = nextVal;
      }
      const t = formatTime(rec.time);
      const d = formatTime(rec.duration);
      if (masterSeekTime.textContent !== t) {
        masterSeekTime.textContent = t;
      }
      if (masterSeekDuration.textContent !== d) {
        masterSeekDuration.textContent = d;
      }
    }
  } else if (
    videos.length === 0 &&
    (!masterSeekBar.disabled || masterSeekTime.textContent !== '0:00')
  ) {
    // Nothing is loaded: show a neutral, disabled seek bar.
    masterSeekBar.max = '100';
    masterSeekBar.value = '0';
    masterSeekBar.disabled = true;
    masterSeekTime.textContent = '0:00';
    masterSeekDuration.textContent = '0:00';
  }
  // Update per-tile control bars (F-07)
  for (const v of videos) {
    updateTileControlBar(v);
  }
  scheduleSeekbarUpdate();
}

const endMasterSeekDrag = () => {
  _seekDragging = false;
};
masterSeekBar.addEventListener('pointerdown', () => {
  _seekDragging = true;
});
masterSeekBar.addEventListener('pointerup', endMasterSeekDrag);
masterSeekBar.addEventListener('pointercancel', endMasterSeekDrag);
window.addEventListener('pointerup', endMasterSeekDrag);
masterSeekBar.addEventListener('input', () => {
  const time = parseFloat(masterSeekBar.value);
  if (Number.isFinite(time)) {
    masterSeekTime.textContent = formatTime(time);
  }
});
masterSeekBar.addEventListener('change', () => {
  _seekDragging = false;
  const time = parseFloat(masterSeekBar.value);
  if (Number.isFinite(time)) {
    const reference = getSeekReference();
    if (reference) {
      seekLinked(reference, time);
    }
  }
});

scheduleSeekbarUpdate();

async function restoreTileSelections() {
  const storedTileId = await storageAdapter.getItem('audioFocusTileId');
  const legacyVideoId = await storageAdapter.getItem('audioFocusVideoId');
  const master =
    videos.find((v) => v.tileId === storedTileId) ||
    (!storedTileId && videos.find((v) => v.id === legacyVideoId));
  if (master && !state.audioFocusTileId) {
    updateAudioFocus(master);
  }
  const focusedTileId = await storageAdapter.getItem('focusTileId');
  if (!isFocusModeActive() && videos.some((v) => v.tileId === focusedTileId)) {
    toggleFocusMode(focusedTileId);
  }
}

function setAudioFocus(entry) {
  const next = entry && entry.tileId === state.audioFocusTileId ? null : entry;
  if (next && state.allMuted) {
    // Choosing a tile to listen to ends the overall mute.
    state.allMuted = false;
    updateMuteIcon();
  }
  updateAudioFocus(next);
  if (next && state.audioMode === 'normal' && videos.length > 1) {
    showToast('音声モードが「通常」のため、ほかのタイルの音も鳴ります。', {
      key: 'audio-mode',
      duration: 8000,
      actionLabel: 'この動画だけ聞く',
      onAction: () => {
        audioModeSelect.value = 'solo';
        audioModeSelect.dispatchEvent(new Event('change'));
      },
    });
  }
}

/** Bring a freshly loaded player in line with the current volume, mute and speed. */
function applyTileDefaults(entry) {
  applyAudioFocus();
  if (state.playbackRate !== 1) {
    sendCommand(entry.iframe, 'setPlaybackRate', [state.playbackRate]);
  }
}

function updateAudioFocus(entry) {
  const tileId = entry?.tileId ?? null;
  state.audioFocusTileId = tileId;
  state.audioFocusVideoId = entry?.id ?? null;
  storageAdapter.setItem('audioFocusTileId', tileId);
  storageAdapter.setItem('audioFocusVideoId', state.audioFocusVideoId);

  for (const v of videos) {
    if (v.tile) {
      v.tile.classList.toggle('audio-master', v.tileId === tileId);
      const btn = v.tile.querySelector('.tile-audio-btn');
      if (btn) {
        const isMaster = v.tileId === tileId;
        btn.setAttribute('aria-pressed', String(isMaster));
        setIcon(btn, isMaster ? 'volume' : 'volume-off');
      }
    }
  }
  applyAudioFocus();
}

function applyAudioFocus() {
  const masterTileId = state.audioFocusTileId;
  const vol = parseInt(volumeAll.value, 10);

  if (state.allMuted) {
    videos.forEach((v) => sendCommand(v.iframe, 'mute'));
    return;
  }

  if (!masterTileId || state.audioMode === 'normal') {
    for (const v of videos) {
      sendCommand(v.iframe, 'unMute');
      sendCommand(v.iframe, 'setVolume', [vol]);
    }
    return;
  }

  if (state.audioMode === 'solo') {
    for (const v of videos) {
      if (v.tileId === masterTileId) {
        sendCommand(v.iframe, 'unMute');
        sendCommand(v.iframe, 'setVolume', [vol]);
      } else {
        sendCommand(v.iframe, 'mute');
      }
    }
    return;
  }

  if (state.audioMode === 'ducking') {
    const duckedVol = Math.round(vol * DUCKING_RATIO);
    for (const v of videos) {
      sendCommand(v.iframe, 'unMute');
      sendCommand(v.iframe, 'setVolume', [v.tileId === masterTileId ? vol : duckedVol]);
    }
  }
}

// Call after initializeApp
initLayout();
loadLayoutSettings();

// ========== Zoom Loupe (Magnifying Glass) ==========
function toggleZoomPanel(videoEntry) {
  if (!zoomLoupeController) {
    return;
  }
  zoomLoupeController.toggleZoomPanel(videoEntry);
}
