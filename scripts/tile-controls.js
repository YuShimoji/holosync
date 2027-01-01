/**
 * @file scripts/tile-controls.js
 * @brief Per-tile playback row: seek, play/pause, volume, time, title and queue.
 */
import { playerStates, state } from './state.js';
import { sendCommand } from './player.js';
import { isLikelyLive, seekAlone, seekLinked } from './sync.js';
import { icon, setIcon, setLabel } from './icons.js';

// Cache the master volume slider once. updateTileControlBar runs in a tight
// loop, so calling getElementById per call per tile is measurable overhead.
let _masterVolSliderEl = null;
function getMasterVolumeSlider() {
  if (!_masterVolSliderEl || !_masterVolSliderEl.isConnected) {
    _masterVolSliderEl = document.getElementById('volumeAll');
  }
  return _masterVolSliderEl;
}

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

function makeCtrlButton(className, iconName, label) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `tile-ctrl-btn ${className}`;
  btn.appendChild(icon(iconName));
  setLabel(btn, label);
  return btn;
}

/**
 * Create the playback row for a single tile.
 * Appends the bar to videoEntry.tile and stores references on videoEntry.controlBar.
 * The tile title (videoEntry.infoHeaderEl) is placed in the row when present.
 */
export function createTileControlBar(videoEntry) {
  const bar = document.createElement('div');
  bar.className = 'tile-control-bar';

  // --- Seek bar ---
  const seekWrap = document.createElement('div');
  seekWrap.className = 'tile-seek-wrap';
  const seekBar = document.createElement('input');
  seekBar.type = 'range';
  seekBar.className = 'tile-seek';
  seekBar.min = '0';
  seekBar.max = '100';
  seekBar.step = '0.1';
  seekBar.value = '0';
  seekBar.setAttribute('aria-label', 'シーク（全タイル）');
  seekWrap.appendChild(seekBar);

  // --- Control row ---
  const ctrlRow = document.createElement('div');
  ctrlRow.className = 'tile-ctrl-row';

  const playBtn = makeCtrlButton('tile-ctrl-play', 'play', 'この動画を再生');

  const volWrap = document.createElement('div');
  volWrap.className = 'tile-ctrl-vol-wrap';
  const muteBtn = makeCtrlButton('tile-ctrl-mute', 'volume', '全体をミュート');
  const volSlider = document.createElement('input');
  volSlider.type = 'range';
  volSlider.className = 'tile-ctrl-vol';
  volSlider.min = '0';
  volSlider.max = '100';
  volSlider.step = '1';
  volSlider.value = '50';
  volSlider.setAttribute('aria-label', '全体の音量');
  volWrap.append(muteBtn, volSlider);

  const timeDisplay = document.createElement('span');
  timeDisplay.className = 'tile-ctrl-time';
  timeDisplay.textContent = '0:00 / 0:00';

  ctrlRow.append(playBtn, volWrap, timeDisplay);
  if (videoEntry.infoHeaderEl) {
    ctrlRow.appendChild(videoEntry.infoHeaderEl);
  } else {
    const spacer = document.createElement('span');
    spacer.className = 'tile-ctrl-spacer';
    ctrlRow.appendChild(spacer);
  }

  bar.append(seekWrap, ctrlRow);

  // --- Event handlers ---
  let seekDragging = false;

  playBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const rec = playerStates.get(videoEntry.iframe?.contentWindow);
    const isPlaying = rec && rec.state === 1;
    sendCommand(videoEntry.iframe, isPlaying ? 'pauseVideo' : 'playVideo');
  });

  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const masterVolSlider = getMasterVolumeSlider();
    const currentVol = masterVolSlider ? parseInt(masterVolSlider.value, 10) : 50;
    if (!state.allMuted && currentVol === 0) {
      // Silent because the slider is at zero: give it an audible level.
      _setMasterVolume(50);
    } else {
      // One mute for the whole app: the same switch as the command bar.
      document.getElementById('muteToggle')?.click();
    }
  });

  volSlider.addEventListener('input', (e) => {
    e.stopPropagation();
    _setMasterVolume(parseInt(e.target.value, 10));
  });

  const endTileSeekDrag = () => {
    seekDragging = false;
  };
  seekBar.addEventListener('pointerdown', () => {
    seekDragging = true;
    window.addEventListener('pointerup', endTileSeekDrag, { once: true });
    window.addEventListener('pointercancel', endTileSeekDrag, { once: true });
  });
  seekBar.addEventListener('blur', endTileSeekDrag);
  seekBar.addEventListener('input', (e) => {
    e.stopPropagation();
    const time = parseFloat(seekBar.value);
    if (Number.isFinite(time)) {
      timeDisplay.textContent = formatTime(time) + ' / ' + formatTime(parseFloat(seekBar.max) || 0);
    }
  });
  seekBar.addEventListener('change', (e) => {
    e.stopPropagation();
    seekDragging = false;
    const time = parseFloat(seekBar.value);
    if (Number.isFinite(time)) {
      if (state.alignMode) {
        // While lining up by hand, each tile moves on its own.
        seekAlone(videoEntry, time);
      } else {
        seekLinked(videoEntry, time);
      }
    }
  });

  videoEntry.tile.appendChild(bar);

  videoEntry.controlBar = {
    el: bar,
    row: ctrlRow,
    seekBar,
    playBtn,
    muteBtn,
    volSlider,
    timeDisplay,
    seekDragging: () => seekDragging,
    _lastUpdate: 0,
    _isPlaying: null,
    _muted: null,
  };
}

/**
 * Update the playback row to reflect the current player state (~5 Hz).
 */
export function updateTileControlBar(videoEntry) {
  const cb = videoEntry.controlBar;
  if (!cb) {
    return;
  }
  const win = videoEntry.iframe?.contentWindow;
  if (!win) {
    return;
  }
  const rec = playerStates.get(win);
  if (!rec) {
    return;
  }

  // Volume follows the master slider even when the player is quiet.
  const masterVolSlider = getMasterVolumeSlider();
  if (masterVolSlider) {
    const masterVol = parseInt(masterVolSlider.value, 10);
    if (parseInt(cb.volSlider.value, 10) !== masterVol) {
      cb.volSlider.value = String(masterVol);
    }
    const muted = state.allMuted || masterVol === 0;
    if (cb._muted !== muted) {
      cb._muted = muted;
      setIcon(cb.muteBtn, muted ? 'volume-off' : 'volume');
      setLabel(cb.muteBtn, muted ? '全体のミュートを解除' : '全体をミュート');
    }
  }

  if (rec.lastUpdate === cb._lastUpdate) {
    return;
  }
  cb._lastUpdate = rec.lastUpdate;

  const isPlaying = rec.state === 1;
  if (cb._isPlaying !== isPlaying) {
    cb._isPlaying = isPlaying;
    setIcon(cb.playBtn, isPlaying ? 'pause' : 'play');
    setLabel(cb.playBtn, isPlaying ? 'この動画を一時停止' : 'この動画を再生');
  }

  const live = isLikelyLive(rec);
  videoEntry.tile.classList.toggle('is-live', live);
  if (live) {
    cb.seekBar.max = '1';
    cb.seekBar.value = '1';
    cb.seekBar.disabled = true;
    cb.timeDisplay.textContent = 'LIVE';
  } else if (!cb.seekDragging()) {
    const duration = rec.duration || 0;
    const time = rec.time || 0;
    cb.seekBar.disabled = false;
    cb.seekBar.max = String(duration);
    cb.seekBar.value = String(time);
    cb.timeDisplay.textContent = formatTime(time) + ' / ' + formatTime(duration);
  }
}

/**
 * Remove the playback row from a tile and clean up references.
 */
export function destroyTileControlBar(videoEntry) {
  if (videoEntry.controlBar) {
    videoEntry.controlBar.el.remove();
    videoEntry.controlBar = null;
  }
}

// --- Internal helpers ---

function _setMasterVolume(val) {
  const masterVolSlider = getMasterVolumeSlider();
  const volumeValEl = document.getElementById('volumeVal');
  if (masterVolSlider) {
    masterVolSlider.value = String(val);
    if (volumeValEl) {
      volumeValEl.textContent = String(val);
    }
    // Dispatch input event to trigger master volume handler
    masterVolSlider.dispatchEvent(new Event('input', { bubbles: true }));
  }
}
