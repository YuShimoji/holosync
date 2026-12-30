/**
 * @file scripts/align.js
 * @brief Line up videos that started at different times: pause each one on the
 *   same scene, then keep that difference as the tile offsets.
 */
import { videos, playerStates, state, SYNC_GROUPS } from './state.js';
import { sendCommand, applySyncGroupUI, persistVideos, setTileOffset } from './player.js';
import { seekAlone, setHold } from './sync.js';
import { showToast } from './ui.js';
import { isDialogOpen } from './dialog.js';

const NUDGES = [-10, -1, -0.1, 0.1, 1, 10];
const REFRESH_MS = 200;

const toggleBtn = document.getElementById('alignToggle');
const panel = document.getElementById('alignPanel');
const list = document.getElementById('alignList');
const applyBtn = document.getElementById('alignApply');
const cancelBtn = document.getElementById('alignCancel');
const masterSeek = document.querySelector('.cmd-seek');

let _timer = null;
let _wasPlaying = [];
/** Tiles the user left out of this alignment. */
const _excluded = new Set();

const recordOf = (v) => playerStates.get(v.iframe?.contentWindow);

function formatPrecise(seconds) {
  const tenths = Math.max(0, Math.round(seconds * 10));
  const whole = Math.floor(tenths / 10);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = `${String(whole % 60).padStart(2, '0')}.${tenths % 10}`;
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function nudge(v, delta) {
  const rec = recordOf(v);
  if (typeof rec?.time !== 'number') {
    return;
  }
  seekAlone(v, Math.max(0, rec.time + delta));
  refresh();
}

function renderRows() {
  list.textContent = '';
  for (const v of videos) {
    const title = v.meta?.title || v.infoTitleEl?.textContent || v.id;
    const row = document.createElement('li');
    row.className = 'align-row';
    row.dataset.tileId = v.tileId;

    const name = document.createElement('label');
    name.className = 'align-name';
    name.title = title;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = !_excluded.has(v.tileId);
    check.addEventListener('change', () => {
      if (check.checked) {
        _excluded.delete(v.tileId);
      } else {
        _excluded.add(v.tileId);
      }
      refresh();
    });
    const text = document.createElement('span');
    text.textContent = title;
    name.append(check, text);

    const time = document.createElement('span');
    time.className = 'align-time num';

    const buttons = document.createElement('span');
    buttons.className = 'align-nudges';
    for (const delta of NUDGES) {
      const label = `${delta > 0 ? '+' : '−'}${Math.abs(delta)}`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'align-nudge num';
      btn.textContent = label;
      btn.setAttribute('aria-label', `${title} を ${label} 秒動かす`);
      btn.addEventListener('click', () => nudge(v, delta));
      buttons.appendChild(btn);
    }
    row.append(name, time, buttons);
    list.appendChild(row);
  }
  refresh();
}

const chosenTiles = () =>
  videos.filter((v) => !_excluded.has(v.tileId) && typeof recordOf(v)?.time === 'number');

function refresh() {
  for (const row of list.children) {
    const v = videos.find((entry) => entry.tileId === row.dataset.tileId);
    const time = v && recordOf(v)?.time;
    row.querySelector('.align-time').textContent =
      typeof time === 'number' ? formatPrecise(time) : '読み込み中';
  }
  applyBtn.disabled = chosenTiles().length < 2;
}

function openAlign() {
  if (videos.length < 2) {
    showToast('そろえるには、動画が 2 本以上必要です。', { key: 'sync' });
    return;
  }
  state.alignMode = true;
  _excluded.clear();
  _wasPlaying = videos.filter((v) => recordOf(v)?.state === 1);
  _wasPlaying.forEach((v) => sendCommand(v.iframe, 'pauseVideo'));
  masterSeek.inert = true;
  panel.hidden = false;
  toggleBtn.setAttribute('aria-expanded', 'true');
  renderRows();
  _timer = setInterval(refresh, REFRESH_MS);
}

function closeAlign({ resume }) {
  state.alignMode = false;
  clearInterval(_timer);
  masterSeek.inert = false;
  panel.hidden = true;
  toggleBtn.setAttribute('aria-expanded', 'false');
  if (resume) {
    _wasPlaying
      .filter((v) => videos.includes(v))
      .forEach((v) => sendCommand(v.iframe, 'playVideo'));
  }
  _wasPlaying = [];
}

/** Keep the current differences between the chosen tiles and put them in one group. */
function applyAlign() {
  const chosen = chosenTiles();
  if (chosen.length < 2) {
    return;
  }
  const others = videos.filter((v) => !chosen.includes(v));
  // Tiles left out must not share the group: their offsets have another meaning.
  const groupId =
    [chosen[0].syncGroupId, ...SYNC_GROUPS].find(
      (id) => id && !others.some((v) => v.syncGroupId === id)
    ) || null;
  if (!groupId) {
    showToast('空いている同期グループがありません。外した動画を独立にしてください。', {
      key: 'sync',
      kind: 'error',
    });
    return;
  }
  const before = chosen.map((v) => ({ v, groupId: v.syncGroupId, offsetMs: v.offsetMs }));
  const base = recordOf(chosen[0]).time;
  for (const v of chosen) {
    setTileState(v, groupId, Math.round((recordOf(v).time - base) * 1000));
  }
  persistVideos();
  closeAlign({ resume: true });
  showToast(`${chosen.length} 本をこの瞬間でそろえました。`, {
    key: 'sync',
    duration: 8000,
    actionLabel: '元に戻す',
    onAction: () => {
      before
        .filter((entry) => videos.includes(entry.v))
        .forEach((entry) => setTileState(entry.v, entry.groupId, entry.offsetMs));
      persistVideos();
    },
  });
}

function setTileState(v, groupId, offsetMs) {
  v.syncGroupId = groupId;
  setHold(v, null);
  applySyncGroupUI(v.tile, groupId);
  setTileOffset(v, offsetMs);
}

export function initAlign() {
  toggleBtn.addEventListener('click', () =>
    state.alignMode ? closeAlign({ resume: true }) : openAlign()
  );
  applyBtn.addEventListener('click', applyAlign);
  cancelBtn.addEventListener('click', () => closeAlign({ resume: true }));
  document.addEventListener('holosync:tiles-changed', () => {
    if (!state.alignMode) {
      return;
    }
    if (videos.length < 2) {
      closeAlign({ resume: false });
    } else {
      renderRows();
    }
  });
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && state.alignMode && !isDialogOpen()) {
        e.stopImmediatePropagation();
        closeAlign({ resume: true });
        toggleBtn.focus();
      }
    },
    true
  );
}
