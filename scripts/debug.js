/**
 * @file scripts/debug.js
 * @brief Sync status chip (always on) and the sync diagnostics panel (on demand).
 */
import { videos, playerStates, suspendedPlayers, SYNC_SETTINGS } from './state.js';
import {
  getSuspensionReason,
  pickLeader,
  getStateLabel,
  isLikelyLive,
  relativeOffsetSec,
} from './sync.js';
import { getLiveProbeSnapshot, renderLiveProbeDebugHtml } from './live-probe.js';

const debugToggle = document.getElementById('debugToggle');
const debugPanel = document.getElementById('debugPanel');
const debugClose = document.getElementById('debugClose');
const debugContent = document.getElementById('debugContent');
const syncChipLabel = document.getElementById('syncChipLabel');

const CHIP_UPDATE_INTERVAL_MS = 1000;
const PANEL_UPDATE_INTERVAL_MS = 500;

const HEALTH_LABEL = {
  idle: '待機中',
  solo: '1 本のみ',
  none: '同期なし',
  ok: '同期 良好',
  warn: '要調整',
  bad: '同期ずれ',
};

/**
 * Classify a drift (seconds) against the configured tolerance.
 * @param {number} driftSec
 * @returns {'ok'|'warn'|'bad'}
 */
function classifyDrift(driftSec) {
  const tolerance = SYNC_SETTINGS.toleranceMs / 1000;
  if (driftSec <= tolerance) {
    return 'ok';
  }
  return driftSec <= tolerance * 2 ? 'warn' : 'bad';
}

/**
 * Read the current sync health without side effects. Drift only means something
 * inside a sync group, measured against that group's leader plus the tile's offset.
 * @param {number} now
 */
function readSyncHealth(now) {
  const activeEntries = [];
  const rejoinQueue = [];
  const groups = new Map();
  for (const v of videos) {
    const win = v.iframe?.contentWindow;
    if (!win) {
      continue;
    }
    const rec = playerStates.get(win);
    const failed = rec?.errorCode !== undefined && rec?.errorCode !== null;
    const reason = failed ? 'error' : getSuspensionReason(rec, now);
    const entry = { v, rec, win, reason };
    (reason ? rejoinQueue : activeEntries).push(entry);
    if (v.syncGroupId) {
      const group = groups.get(v.syncGroupId) || { size: 0, active: [] };
      group.size++;
      if (!reason) {
        group.active.push(entry);
      }
      groups.set(v.syncGroupId, group);
    }
  }

  const leaders = new Set();
  /** @type {Map<object, number>} Signed drift in seconds per tile. */
  const driftByVideo = new Map();
  let groupedCount = 0;
  for (const { size, active } of groups.values()) {
    if (size < 2) {
      continue;
    }
    groupedCount += size;
    const leader = pickLeader(active);
    if (!leader || typeof leader.rec?.time !== 'number') {
      continue;
    }
    leaders.add(leader.v);
    if (isLikelyLive(leader.rec)) {
      // Live streams are not aligned by time, so there is no drift to report.
      continue;
    }
    for (const entry of active) {
      if (entry.v !== leader.v && typeof entry.rec?.time === 'number') {
        const offset = relativeOffsetSec(entry.v, leader.v);
        driftByVideo.set(entry.v, entry.rec.time - leader.rec.time - offset);
      }
    }
  }

  const drifts = [...driftByVideo.values()].map(Math.abs);
  let health = 'idle';
  if (videos.length === 1) {
    health = 'solo';
  } else if (videos.length > 1 && groupedCount === 0) {
    health = 'none';
  } else if (drifts.length > 0) {
    health = classifyDrift(Math.max(...drifts));
  }
  const avgDrift = drifts.length ? drifts.reduce((a, b) => a + b, 0) / drifts.length : 0;
  const maxDrift = drifts.length ? Math.max(...drifts) : 0;
  return {
    activeEntries,
    rejoinQueue,
    leaders,
    driftByVideo,
    groupedCount,
    health,
    avgDrift,
    maxDrift,
  };
}

// ── Status chip ────────────────────────────────────────────

let _lastChipState = '';
function updateSyncChip() {
  if (document.hidden || !debugToggle) {
    return;
  }
  const { health, maxDrift } = readSyncHealth(Date.now());
  const label =
    health === 'warn' || health === 'bad'
      ? `${HEALTH_LABEL[health]} ${maxDrift.toFixed(1)}s`
      : HEALTH_LABEL[health];
  const key = `${health}|${label}`;
  if (key === _lastChipState) {
    return;
  }
  _lastChipState = key;
  debugToggle.dataset.state = health;
  if (syncChipLabel) {
    syncChipLabel.textContent = label;
  }
  debugToggle.title = `同期: ${label}（クリックで診断パネル）`;
}

// ── Diagnostics panel ──────────────────────────────────────

let _panelPollerId = null;
function startPanelPoller() {
  if (_panelPollerId !== null) {
    return;
  }
  _panelPollerId = setInterval(updateDebugPanel, PANEL_UPDATE_INTERVAL_MS);
  updateDebugPanel();
}
function stopPanelPoller() {
  if (_panelPollerId !== null) {
    clearInterval(_panelPollerId);
    _panelPollerId = null;
  }
}

/** @returns {boolean} */
export function isDebugPanelOpen() {
  return Boolean(debugPanel && !debugPanel.hidden);
}

/**
 * Open or close the diagnostics panel. Polling runs only while it is open.
 * @param {boolean} open
 */
export function setDebugPanelOpen(open) {
  if (!debugPanel) {
    return;
  }
  debugPanel.hidden = !open;
  debugToggle?.setAttribute('aria-expanded', String(open));
  if (open) {
    startPanelPoller();
  } else {
    stopPanelPoller();
  }
}

function escapeHtml(text) {
  const el = document.createElement('span');
  el.textContent = text;
  return el.innerHTML;
}

function updateDebugPanel() {
  if (!isDebugPanelOpen()) {
    return;
  }
  const now = Date.now();
  const {
    activeEntries,
    rejoinQueue,
    leaders,
    driftByVideo,
    groupedCount,
    health,
    avgDrift,
    maxDrift,
  } = readSyncHealth(now);

  // Track suspension start times only while someone is looking at them.
  for (const { win, reason } of rejoinQueue.filter((entry) => entry.reason !== 'error')) {
    const previous = suspendedPlayers.get(win);
    if (!previous || previous.reason !== reason) {
      suspendedPlayers.set(win, { since: now, reason });
    }
  }
  for (const { win } of activeEntries) {
    suspendedPlayers.delete(win);
  }

  // The probe is a developer tool: show it only while it is recording.
  const probe = getLiveProbeSnapshot();
  let html = probe.enabled ? renderLiveProbeDebugHtml(probe) : '';
  html += '<div class="health-summary">';
  if (videos.length === 0) {
    html += `<div class="health-indicator" data-health="idle">${HEALTH_LABEL.idle}</div>`;
    html += '<div class="health-metrics">動画を追加して再生を始めると、状態が表示されます。</div>';
  } else {
    html += `<div class="health-indicator" data-health="${health}">同期状態: ${HEALTH_LABEL[health]}</div>`;
    html += `<div class="health-metrics">平均のずれ ${avgDrift.toFixed(2)}s ／ 最大 ${maxDrift.toFixed(2)}s ／ 許容 ${(SYNC_SETTINGS.toleranceMs / 1000).toFixed(2)}s</div>`;
    html += `<div class="health-metrics">同期グループ内 ${groupedCount} 本 ／ 独立 ${videos.length - groupedCount} 本</div>`;
    if (health === 'none') {
      html +=
        '<div class="health-metrics">同期するには、タイル左上のバッジか「再生オプション」で同期グループに入れます。</div>';
    }
  }
  html += '</div>';

  if (videos.length > 0) {
    html +=
      '<table class="debug-table"><thead><tr><th></th><th>動画</th><th>グループ</th><th>時刻</th><th>状態</th><th>ずれ</th><th>最終更新</th><th>最終シーク</th></tr></thead><tbody>';
    for (const v of videos) {
      const rec = playerStates.get(v.iframe?.contentWindow) || {};
      const time = typeof rec.time === 'number' ? rec.time.toFixed(2) : '—';
      const failed = rec.errorCode !== undefined && rec.errorCode !== null;
      const playerLabel = rec.state !== undefined ? getStateLabel(rec.state) : '—';
      const stateLabel = failed ? '再生不可' : playerLabel;
      const lastUpdate = rec.lastUpdate ? new Date(rec.lastUpdate).toLocaleTimeString() : '—';
      const lastSeekAt = rec.lastSeekAt ? new Date(rec.lastSeekAt).toLocaleTimeString() : '—';
      let drift = '—';
      let dot = 'idle';
      if (leaders.has(v)) {
        drift = '基準';
        dot = 'ok';
      } else if (driftByVideo.has(v)) {
        const driftSec = driftByVideo.get(v);
        drift = `${driftSec >= 0 ? '+' : ''}${driftSec.toFixed(2)}s`;
        dot = classifyDrift(Math.abs(driftSec));
      }
      html += `<tr><td><span class="health-dot" data-health="${dot}"></span></td><td class="debug-title">${escapeHtml(v.meta?.title || v.id)}</td><td>${v.syncGroupId || '独立'}</td><td class="num">${time}</td><td>${stateLabel}</td><td class="num">${drift}</td><td class="num">${lastUpdate}</td><td class="num">${lastSeekAt}</td></tr>`;
    }
    html += '</tbody></table>';
  }
  debugContent.innerHTML = html;
}

function setupDebugPanel() {
  debugToggle?.addEventListener('click', () => {
    setDebugPanelOpen(!isDebugPanelOpen());
  });
  debugClose?.addEventListener('click', () => {
    setDebugPanelOpen(false);
    debugToggle?.focus();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPanelPoller();
    } else if (isDebugPanelOpen()) {
      startPanelPoller();
    }
  });
  setInterval(updateSyncChip, CHIP_UPDATE_INTERVAL_MS);
  updateSyncChip();
}

export function initDebugPanel() {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupDebugPanel);
  } else {
    setupDebugPanel();
  }
}
