/**
 * @file scripts/debug.js
 * @brief Sync status chip (always on) and the sync diagnostics panel (on demand).
 */
import { videos, playerStates, suspendedPlayers, SYNC_SETTINGS } from './state.js';
import { getSuspensionReason, pickLeader, getStateLabel } from './sync.js';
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
 * Read the current sync health without side effects.
 * @param {number} now
 */
function readSyncHealth(now) {
  const activeEntries = [];
  const rejoinQueue = [];
  for (const v of videos) {
    const win = v.iframe?.contentWindow;
    if (!win) {
      continue;
    }
    const rec = playerStates.get(win);
    const reason = getSuspensionReason(rec, now);
    if (reason) {
      rejoinQueue.push({ v, rec, win, reason });
    } else {
      activeEntries.push({ v, rec, win });
    }
  }
  const leaderEntry = pickLeader(activeEntries);
  const drifts = [];
  if (leaderEntry && typeof leaderEntry.rec?.time === 'number') {
    for (const entry of activeEntries) {
      if (entry.v === leaderEntry.v || typeof entry.rec?.time !== 'number') {
        continue;
      }
      drifts.push(Math.abs(entry.rec.time - leaderEntry.rec.time));
    }
  }
  let health = 'idle';
  if (videos.length === 1) {
    health = 'solo';
  } else if (drifts.length > 0) {
    health = classifyDrift(Math.max(...drifts));
  }
  const avgDrift = drifts.length ? drifts.reduce((a, b) => a + b, 0) / drifts.length : 0;
  const maxDrift = drifts.length ? Math.max(...drifts) : 0;
  return { activeEntries, rejoinQueue, leaderEntry, health, avgDrift, maxDrift };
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

function updateDebugPanel() {
  if (!isDebugPanelOpen()) {
    return;
  }
  const now = Date.now();
  const { activeEntries, rejoinQueue, leaderEntry, health, avgDrift, maxDrift } =
    readSyncHealth(now);

  // Track suspension start times only while someone is looking at them.
  for (const { win, reason } of rejoinQueue) {
    const previous = suspendedPlayers.get(win);
    if (!previous || previous.reason !== reason) {
      suspendedPlayers.set(win, { since: now, reason });
    }
  }
  for (const { win } of activeEntries) {
    suspendedPlayers.delete(win);
  }

  let html = renderLiveProbeDebugHtml(getLiveProbeSnapshot());
  html += '<div class="health-summary">';
  if (videos.length === 0) {
    html += `<div class="health-indicator" data-health="idle">${HEALTH_LABEL.idle}</div>`;
    html += '<div class="health-metrics">動画を追加して再生を始めると、状態が表示されます。</div>';
  } else {
    html += `<div class="health-indicator" data-health="${health}">同期状態: ${HEALTH_LABEL[health]}</div>`;
    html += `<div class="health-metrics">平均ドリフト ${avgDrift.toFixed(2)}s ／ 最大 ${maxDrift.toFixed(2)}s ／ 許容 ${(SYNC_SETTINGS.toleranceMs / 1000).toFixed(2)}s</div>`;
    html += `<div class="health-metrics">同期中 ${activeEntries.length} 本 ／ 待機中 ${rejoinQueue.length} 本</div>`;
  }
  html += '</div>';

  if (videos.length > 0) {
    html +=
      '<table class="debug-table"><thead><tr><th></th><th>ID</th><th>時刻</th><th>状態</th><th>ずれ</th><th>最終更新</th><th>最終シーク</th></tr></thead><tbody>';
    for (const v of videos) {
      const rec = playerStates.get(v.iframe?.contentWindow) || {};
      const time = typeof rec.time === 'number' ? rec.time.toFixed(2) : '—';
      const stateLabel = rec.state !== undefined ? getStateLabel(rec.state) : '—';
      const lastUpdate = rec.lastUpdate ? new Date(rec.lastUpdate).toLocaleTimeString() : '—';
      const lastSeekAt = rec.lastSeekAt ? new Date(rec.lastSeekAt).toLocaleTimeString() : '—';
      let drift = '—';
      let dot = 'idle';
      if (leaderEntry?.v === v) {
        drift = '基準';
        dot = 'ok';
      } else if (typeof rec.time === 'number' && typeof leaderEntry?.rec?.time === 'number') {
        const driftSec = rec.time - leaderEntry.rec.time;
        drift = `${driftSec >= 0 ? '+' : ''}${driftSec.toFixed(2)}s`;
        dot = classifyDrift(Math.abs(driftSec));
      }
      html += `<tr><td><span class="health-dot" data-health="${dot}"></span></td><td>${v.id.slice(0, 11)}</td><td class="num">${time}</td><td>${stateLabel}</td><td class="num">${drift}</td><td class="num">${lastUpdate}</td><td class="num">${lastSeekAt}</td></tr>`;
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
