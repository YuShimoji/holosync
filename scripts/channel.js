/**
 * @file scripts/channel.js
 * @brief Channel live monitoring: register YouTube channels, poll for active
 *        live streams, and auto-add detected streams as tiles.
 */
import { youtubeApiKey, hasVideo } from './state.js';
import { createTile } from './player.js';
import { storageAdapter } from './storage.js';
import { onVideosChanged } from './fitmode.js';
import { showToast } from './ui.js';
import { icon, setLabel } from './icons.js';

// ── Constants ─────────────────────────────────────────────

const STORAGE_KEY = 'channelWatchList';
const POLL_INTERVAL_KEY = 'channelPollInterval';
const DEFAULT_POLL_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

// ── Module State ──────────────────────────────────────────

let watchList = []; // Array<ChannelEntry>
let pollTimerId = null;
let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;

// DOM references (set in initChannel)
let channelListEl = null;
let channelUrlInput = null;
let channelAddBtn = null;
let channelRefreshAllBtn = null;
let channelNextCheckEl = null;
let channelQuotaHint = null;
let channelIntervalInput = null;

// ── Persistence ───────────────────────────────────────────

function loadWatchList() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    watchList = raw ? JSON.parse(raw) : [];
  } catch (_) {
    watchList = [];
  }
  try {
    const interval = localStorage.getItem(POLL_INTERVAL_KEY);
    if (interval) {
      pollIntervalMs = Math.min(60 * 60000, Math.max(1 * 60000, Number(interval)));
    }
  } catch (_) {
    /* use default */
  }
}

function saveWatchList() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(watchList));
  // Mirror to storageAdapter so history.js suggestions read the same list.
  void storageAdapter.setItem(STORAGE_KEY, watchList);
}

function savePollInterval() {
  localStorage.setItem(POLL_INTERVAL_KEY, String(pollIntervalMs));
}

// ── Channel URL Parsing ───────────────────────────────────

/**
 * Parse a YouTube channel URL, handle, or channel ID and return { type, value }.
 * Supported: /channel/UCxxxx, /@handle, UCxxxx, @handle (with optional tab suffix).
 * Returns null if the input is not a recognised channel reference.
 */
export function parseChannelInput(input) {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    return null;
  }

  // Raw channel ID: UCxxxxxxxxxxxxxxxxxxxxxx
  if (/^UC[a-zA-Z0-9_-]{22}$/.test(trimmed)) {
    return { type: 'channelId', value: trimmed };
  }

  // Raw @handle
  if (/^@[\p{L}\p{N}_.-]{3,30}$/u.test(trimmed)) {
    return { type: 'handle', value: trimmed };
  }

  // /channel/UCxxxx (with optional tab path like /videos, /streams, /live)
  const channelMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})(?:\/(?:featured|videos|shorts|streams|live|playlists|community|about))?\/?$/i
  );
  if (channelMatch) {
    return { type: 'channelId', value: channelMatch[1] };
  }

  // /@handle (with optional tab path)
  const handleMatch = trimmed.match(
    /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube\.com\/(@[\p{L}\p{N}_.-]{3,30})(?:\/(?:featured|videos|shorts|streams|live|playlists|community|about))?\/?$/iu
  );
  if (handleMatch) {
    return { type: 'handle', value: handleMatch[1] };
  }

  return null;
}

// ── YouTube API Helpers ───────────────────────────────────

/**
 * Resolve a @handle to a channelId + channel name via channels.list API.
 * Cost: 1 unit.
 */
async function resolveHandle(handle) {
  const url =
    'https://www.googleapis.com/youtube/v3/channels' +
    `?part=snippet&forHandle=${encodeURIComponent(handle)}&key=${youtubeApiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`channels.list failed: ${res.status}`);
  }
  const data = await res.json();
  if (!data.items || data.items.length === 0) {
    throw new Error(`Channel not found for handle: ${handle}`);
  }
  const item = data.items[0];
  return { channelId: item.id, name: item.snippet.title };
}

/**
 * Resolve a channelId to its name via channels.list API.
 * Cost: 1 unit.
 */
async function resolveChannelId(channelId) {
  const url =
    'https://www.googleapis.com/youtube/v3/channels' +
    `?part=snippet&id=${encodeURIComponent(channelId)}&key=${youtubeApiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`channels.list failed: ${res.status}`);
  }
  const data = await res.json();
  if (!data.items || data.items.length === 0) {
    throw new Error(`Channel not found: ${channelId}`);
  }
  return { channelId, name: data.items[0].snippet.title };
}

/**
 * Check a channel for active live streams via search.list API.
 * Cost: 100 units per call.
 * Returns an array of { videoId, title }.
 */
async function fetchLiveStreams(channelId) {
  const url =
    'https://www.googleapis.com/youtube/v3/search' +
    `?part=snippet&channelId=${encodeURIComponent(channelId)}` +
    '&eventType=live&type=video' +
    `&key=${youtubeApiKey}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`search.list failed: ${res.status}`);
  }
  const data = await res.json();
  return (data.items || []).map((item) => ({
    videoId: item.id.videoId,
    title: item.snippet.title,
  }));
}

// ── Core Logic ────────────────────────────────────────────

/**
 * Add a channel to the watch list.
 * @param {string} input - Channel URL or handle string.
 */
export async function addChannel(input) {
  if (!youtubeApiKey) {
    showChannelError('チャンネル監視には YouTube Data API キーが必要です（設定タブ）。');
    return false;
  }
  const parsed = parseChannelInput(input);
  if (!parsed) {
    showChannelError(
      '対応していない形式です。@handle、UC…、またはチャンネル URL を入力してください。'
    );
    return false;
  }

  // Resolve channelId and name
  let channelId, name, handle;
  try {
    if (parsed.type === 'handle') {
      handle = parsed.value;
      const resolved = await resolveHandle(handle);
      channelId = resolved.channelId;
      name = resolved.name;
    } else {
      channelId = parsed.value;
      handle = null;
      const resolved = await resolveChannelId(channelId);
      name = resolved.name;
    }
  } catch (err) {
    showChannelError(`チャンネルを確認できませんでした: ${err.message}`);
    return false;
  }

  // Duplicate check
  if (watchList.some((ch) => ch.channelId === channelId)) {
    showChannelError('このチャンネルは既に登録されています。');
    return false;
  }

  const entry = {
    channelId,
    name,
    handle: handle || null,
    addedAt: Date.now(),
    lastChecked: 0,
    liveVideoIds: [],
  };

  watchList.push(entry);
  saveWatchList();
  renderChannelList();
  clearChannelError();

  // Immediate first check
  await checkChannelLive(entry);

  // Start polling if not running
  ensurePolling();
  return true;
}

/**
 * Remove a channel from the watch list (with undo toast).
 */
function removeChannel(channelId) {
  const index = watchList.findIndex((ch) => ch.channelId === channelId);
  if (index === -1) {
    return;
  }
  const [removed] = watchList.splice(index, 1);
  saveWatchList();
  renderChannelList();
  if (watchList.length === 0) {
    stopPolling();
  }
  const label = removed.handle || removed.name;
  showToast(`「${label}」の監視を解除しました。`, {
    duration: 6000,
    actionLabel: '元に戻す',
    onAction: () => {
      if (!watchList.some((ch) => ch.channelId === removed.channelId)) {
        watchList.splice(Math.min(index, watchList.length), 0, removed);
        saveWatchList();
        renderChannelList();
        ensurePolling();
      }
    },
  });
}

/**
 * Check a single channel for live streams and auto-add new ones.
 */
async function checkChannelLive(entry) {
  try {
    const liveStreams = await fetchLiveStreams(entry.channelId);
    entry.lastChecked = Date.now();

    const currentIds = liveStreams.map((s) => s.videoId);

    // Detect new live streams
    let added = false;
    for (const stream of liveStreams) {
      if (!entry.liveVideoIds.includes(stream.videoId) && !hasVideo(stream.videoId)) {
        createTile(stream.videoId);
        showChannelNotification(entry.name, stream.title);
        added = true;
      }
    }
    if (added) {
      onVideosChanged();
    }

    // Update tracked live IDs
    entry.liveVideoIds = currentIds;
    saveWatchList();
    renderChannelItem(entry);
  } catch (err) {
    console.warn(`[channel] check failed for ${entry.name}:`, err.message);
  }
}

/**
 * Check all channels.
 */
async function checkAllChannels() {
  if (!youtubeApiKey || checkAllChannels._inProgress === true) {
    return;
  }
  checkAllChannels._inProgress = true;
  try {
    for (const entry of watchList) {
      await checkChannelLive(entry);
    }
    updateNextCheckDisplay();
  } finally {
    checkAllChannels._inProgress = false;
  }
}

// ── Polling ───────────────────────────────────────────────

function ensurePolling() {
  if (pollTimerId !== null || watchList.length === 0) {
    return;
  }
  pollTimerId = setInterval(() => {
    if (document.visibilityState === 'hidden') {
      return;
    }
    checkAllChannels();
  }, pollIntervalMs);
  updateNextCheckDisplay();
}

function stopPolling() {
  if (pollTimerId !== null) {
    clearInterval(pollTimerId);
    pollTimerId = null;
  }
  updateNextCheckDisplay();
}

function restartPolling() {
  stopPolling();
  ensurePolling();
}

// ── UI Rendering ──────────────────────────────────────────

function renderChannelList() {
  if (!channelListEl) {
    return;
  }
  channelListEl.innerHTML = '';
  for (const entry of watchList) {
    const li = createChannelItemElement(entry);
    channelListEl.appendChild(li);
  }
  updateQuotaHint();
  updateNextCheckDisplay();
}

function createChannelItemElement(entry) {
  const li = document.createElement('li');
  li.className = 'channel-item';
  li.dataset.channelId = entry.channelId;

  const nameSpan = document.createElement('span');
  nameSpan.className = 'channel-name';
  nameSpan.textContent = entry.handle || entry.name;
  nameSpan.title = entry.name;

  const statusSpan = document.createElement('span');
  statusSpan.className = 'channel-status';
  updateStatusSpan(statusSpan, entry);

  const label = entry.handle || entry.name;
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'list-row-btn channel-refresh-btn';
  refreshBtn.appendChild(icon('sync', 'icon-sm'));
  setLabel(refreshBtn, `${label} をいますぐ確認`);
  refreshBtn.addEventListener('click', async () => {
    if (!youtubeApiKey) {
      return;
    }
    refreshBtn.disabled = true;
    await checkChannelLive(entry);
    refreshBtn.disabled = false;
  });

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'list-row-btn danger channel-remove-btn';
  removeBtn.appendChild(icon('trash', 'icon-sm'));
  setLabel(removeBtn, `${label} の監視をやめる`);
  removeBtn.addEventListener('click', () => removeChannel(entry.channelId));

  li.append(nameSpan, statusSpan, refreshBtn, removeBtn);
  return li;
}

function renderChannelItem(entry) {
  if (!channelListEl) {
    return;
  }
  const li = channelListEl.querySelector(`[data-channel-id="${entry.channelId}"]`);
  if (!li) {
    return;
  }
  const statusSpan = li.querySelector('.channel-status');
  if (statusSpan) {
    updateStatusSpan(statusSpan, entry);
  }
}

function updateStatusSpan(el, entry) {
  const count = entry.liveVideoIds.length;
  if (count > 0) {
    el.textContent = count > 1 ? `LIVE ×${count}` : 'LIVE';
    el.classList.add('is-live');
  } else {
    el.textContent = entry.lastChecked ? '配信なし' : '未確認';
    el.classList.remove('is-live');
  }
}

function updateQuotaHint() {
  if (!channelQuotaHint) {
    return;
  }
  if (watchList.length >= 3) {
    channelQuotaHint.textContent = `注意: ${watchList.length}件登録中。日次クォータ(10,000 units)を圧迫する可能性があります。`;
    channelQuotaHint.hidden = false;
  } else {
    channelQuotaHint.hidden = true;
  }
}

function updateNextCheckDisplay() {
  if (!channelNextCheckEl) {
    return;
  }
  if (pollTimerId === null || watchList.length === 0) {
    channelNextCheckEl.textContent = '';
    return;
  }
  // Find the most recent lastChecked to estimate next check
  const latestCheck = Math.max(...watchList.map((ch) => ch.lastChecked));
  if (latestCheck > 0) {
    const nextTime = new Date(latestCheck + pollIntervalMs);
    const hh = String(nextTime.getHours()).padStart(2, '0');
    const mm = String(nextTime.getMinutes()).padStart(2, '0');
    channelNextCheckEl.textContent = `次回チェック: ${hh}:${mm}`;
  }
}

function showChannelNotification(channelName, videoTitle) {
  // Toasts stay visible regardless of sidebar/immersive state.
  showToast(`${channelName} がライブ配信を開始: ${videoTitle}`, { kind: 'live', duration: 6000 });
}

function showChannelError(msg) {
  const errorEl = document.getElementById('channelError');
  if (errorEl) {
    errorEl.textContent = msg;
    errorEl.hidden = false;
  }
}

function clearChannelError() {
  const errorEl = document.getElementById('channelError');
  if (errorEl) {
    errorEl.hidden = true;
  }
}

// ── Interval Control ──────────────────────────────────────

function updateIntervalFromInput() {
  if (!channelIntervalInput) {
    return;
  }
  const rawMinutes = parseInt(channelIntervalInput.value, 10);
  const minutes = Math.min(60, Math.max(1, Number.isFinite(rawMinutes) ? rawMinutes : 15));
  channelIntervalInput.value = String(minutes);
  pollIntervalMs = minutes * 60 * 1000;
  savePollInterval();
  restartPolling();
}

// ── Channel Presets ───────────────────────────────────────

let chPresetListEl = null;
let chPresetNameInput = null;
let chPresetSaveBtn = null;

async function saveCurrentChannelPreset() {
  const name = chPresetNameInput?.value.trim();
  if (!name) {
    showToast('チャンネルプリセット名を入力してください。', { kind: 'error' });
    chPresetNameInput?.focus();
    return;
  }
  if (watchList.length === 0) {
    showToast('保存する監視チャンネルがありません。先にチャンネルを登録してください。', {
      kind: 'error',
    });
    return;
  }
  // Store channel entries without transient state
  const channels = watchList.map((ch) => ({
    channelId: ch.channelId,
    name: ch.name,
    handle: ch.handle,
  }));
  await storageAdapter.saveChannelPreset(name, channels);
  chPresetNameInput.value = '';
  await renderChannelPresets();
  showToast(`チャンネルセット「${name}」を保存しました。`);
}

async function loadChannelPreset(name) {
  const presets = await storageAdapter.loadChannelPresets();
  const preset = presets.find((p) => p.name === name);
  if (!preset) {
    return;
  }

  // Replace current watchList with preset channels
  stopPolling();
  watchList = preset.channels.map((ch) => ({
    channelId: ch.channelId,
    name: ch.name,
    handle: ch.handle || null,
    addedAt: Date.now(),
    lastChecked: 0,
    liveVideoIds: [],
  }));
  saveWatchList();
  renderChannelList();

  // Start monitoring the loaded channels
  if (youtubeApiKey && watchList.length > 0) {
    setTimeout(() => {
      checkAllChannels();
      ensurePolling();
    }, 1000);
  }
}

async function deleteChannelPreset(name) {
  const presets = await storageAdapter.loadChannelPresets();
  const removed = presets.find((p) => p.name === name);
  await storageAdapter.deleteChannelPreset(name);
  await renderChannelPresets();
  if (removed) {
    showToast(`チャンネルセット「${name}」を削除しました。`, {
      duration: 6000,
      actionLabel: '元に戻す',
      onAction: async () => {
        await storageAdapter.saveChannelPreset(removed.name, removed.channels);
        await renderChannelPresets();
      },
    });
  }
}

async function renderChannelPresets() {
  if (!chPresetListEl) {
    return;
  }
  const presets = await storageAdapter.loadChannelPresets();
  chPresetListEl.innerHTML = '';

  if (presets.length === 0) {
    return;
  }

  for (const preset of presets) {
    const li = document.createElement('li');
    li.className = 'ch-preset-item';

    const info = document.createElement('span');
    info.className = 'ch-preset-info';
    info.textContent = `${preset.name} (${preset.channels.length}ch)`;
    info.title = preset.channels.map((c) => c.handle || c.name).join(', ');

    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'list-row-btn ch-preset-load-btn';
    loadBtn.textContent = '読み込む';
    loadBtn.title = `「${preset.name}」で監視リストを置き換える`;
    loadBtn.addEventListener('click', () => loadChannelPreset(preset.name));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'list-row-btn danger ch-preset-del-btn';
    delBtn.appendChild(icon('trash', 'icon-sm'));
    setLabel(delBtn, `チャンネルセット「${preset.name}」を削除`);
    delBtn.addEventListener('click', () => deleteChannelPreset(preset.name));

    li.append(info, loadBtn, delBtn);
    chPresetListEl.appendChild(li);
  }
}

// ── Initialization ────────────────────────────────────────

/**
 * Initialize channel monitoring module.
 * Call after DOM is ready.
 */
export function initChannel() {
  // Bind DOM
  channelListEl = document.getElementById('channelList');
  channelUrlInput = document.getElementById('channelUrlInput');
  channelAddBtn = document.getElementById('channelAddBtn');
  channelRefreshAllBtn = document.getElementById('channelRefreshAllBtn');
  channelNextCheckEl = document.getElementById('channelNextCheck');
  channelQuotaHint = document.getElementById('channelQuotaHint');
  channelIntervalInput = document.getElementById('channelIntervalInput');

  // Bind preset DOM
  chPresetListEl = document.getElementById('chPresetList');
  chPresetNameInput = document.getElementById('chPresetNameInput');
  chPresetSaveBtn = document.getElementById('chPresetSaveBtn');

  if (chPresetSaveBtn) {
    chPresetSaveBtn.addEventListener('click', saveCurrentChannelPreset);
  }

  // Load persisted data
  loadWatchList();
  if (watchList.length > 0) {
    void storageAdapter.setItem(STORAGE_KEY, watchList);
  }

  // Render existing list
  renderChannelList();
  renderChannelPresets();

  // Set interval input value
  if (channelIntervalInput) {
    channelIntervalInput.value = String(Math.round(pollIntervalMs / 60000));
    channelIntervalInput.addEventListener('change', updateIntervalFromInput);
  }

  // Add channel button
  if (channelAddBtn && channelUrlInput) {
    channelAddBtn.addEventListener('click', async () => {
      const val = channelUrlInput.value.trim();
      if (val) {
        const added = await addChannel(val);
        if (added) {
          channelUrlInput.value = '';
        }
      }
    });
    // Allow Enter key in input
    channelUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        channelAddBtn.click();
      }
    });
  }

  // Refresh all button
  if (channelRefreshAllBtn) {
    channelRefreshAllBtn.addEventListener('click', async () => {
      if (!youtubeApiKey) {
        return;
      }
      channelRefreshAllBtn.disabled = true;
      await checkAllChannels();
      channelRefreshAllBtn.disabled = false;
    });
  }

  // Initial check on load (if channels exist)
  if (watchList.length > 0 && youtubeApiKey) {
    // Delay slightly so tiles are ready
    setTimeout(() => {
      checkAllChannels();
      ensurePolling();
    }, 3000);
  }

  // Page visibility: restart polling when tab becomes visible
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && watchList.length > 0) {
      ensurePolling();
    }
  });
}
