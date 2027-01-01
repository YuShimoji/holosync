/**
 * @file scripts/search.js
 * @brief YouTube search, preset management, and API key functions for HoloSync.
 */
import { storageAdapter } from './storage.js';
import { videos, state, youtubeApiKey, setYoutubeApiKey } from './state.js';
import { clearAllTiles, snapshotTiles, persistVideos } from './player.js';
import { showToast } from './ui.js';
import { icon, setLabel } from './icons.js';

// DOM references (preset / API key)
const presetEmpty = document.getElementById('presetEmpty');
const apiKeyInput = document.getElementById('apiKeyInput');
const deleteApiKeyBtn = document.getElementById('deleteApiKeyBtn');
const checkQuotaBtn = document.getElementById('checkQuotaBtn');
const quotaInfo = document.getElementById('quotaInfo');
const savePresetBtn = document.getElementById('savePresetBtn');
const presetNameInput = document.getElementById('presetNameInput');
const presetList = document.getElementById('presetList');

export async function fetchPlaylistItems(playlistId, maxItems = 50) {
  if (!youtubeApiKey) {
    throw new Error('YouTube Data API キーが未設定です。設定タブで入力してください。');
  }
  const items = [];
  let pageToken = '';
  while (items.length < maxItems) {
    const remaining = Math.min(50, maxItems - items.length);
    let url = `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(playlistId)}&maxResults=${remaining}&key=${youtubeApiKey}`;
    if (pageToken) {
      url += `&pageToken=${pageToken}`;
    }
    const response = await fetch(url);
    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}));
      const reason = errBody?.error?.message || `HTTP ${response.status}`;
      throw new Error(`再生リストを取得できませんでした: ${reason}`);
    }
    const data = await response.json();
    for (const item of data.items) {
      const videoId = item.contentDetails?.videoId;
      if (videoId) {
        items.push(videoId);
      }
    }
    if (!data.nextPageToken || items.length >= maxItems) {
      break;
    }
    pageToken = data.nextPageToken;
  }
  return items;
}

async function saveCurrentPreset(name) {
  if (!name.trim()) {
    showToast('プリセット名を入力してください。', { kind: 'error' });
    presetNameInput.focus();
    return;
  }
  const videoEntries = videos.map((v) => ({
    id: v.id,
    queue: v.queue,
    queueIndex: v.queueIndex,
    syncGroupId: v.syncGroupId ?? null,
    offsetMs: v.offsetMs ?? 0,
  }));
  if (videoEntries.length === 0) {
    showToast('保存する動画がありません。先に動画を追加してください。', { kind: 'error' });
    return;
  }

  try {
    await storageAdapter.savePreset(name, videoEntries);
    presetNameInput.value = '';
    loadPresets();
    showToast(`プリセット「${name}」を保存しました。`);
  } catch (error) {
    console.error('Save preset failed:', error);
    showToast('プリセットを保存できませんでした。', { kind: 'error' });
  }
}

async function loadPresets() {
  try {
    const presets = await storageAdapter.loadPresets();
    presetList.innerHTML = '';
    if (presetEmpty) {
      presetEmpty.hidden = presets.length > 0;
    }
    presets.forEach((preset) => {
      const li = document.createElement('li');
      li.className = 'preset-item';
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      li.title = `「${preset.name}」を読み込む（表示中の動画は置き換わります）`;

      const thumbRow = document.createElement('div');
      thumbRow.className = 'preset-thumbs';
      const entries = presetEntries(preset);
      entries.slice(0, 3).forEach(({ id: vid }) => {
        const img = document.createElement('img');
        img.src = `https://img.youtube.com/vi/${vid}/default.jpg`;
        img.alt = '';
        img.className = 'preset-thumb';
        thumbRow.appendChild(img);
      });

      const info = document.createElement('div');
      info.className = 'preset-info';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'preset-name';
      nameSpan.textContent = preset.name;
      const meta = document.createElement('span');
      meta.className = 'preset-meta';
      const count = entries.length;
      const dateStr = preset.updatedAt ? new Date(preset.updatedAt).toLocaleDateString() : '';
      meta.textContent = `${count}本 ${dateStr}`;
      info.appendChild(nameSpan);
      info.appendChild(meta);

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'list-row-btn danger preset-delete';
      deleteBtn.appendChild(icon('trash', 'icon-sm'));
      setLabel(deleteBtn, `プリセット「${preset.name}」を削除`);
      deleteBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await deletePreset(preset);
      });

      li.append(thumbRow, info, deleteBtn);
      li.addEventListener('click', () => loadPreset(preset.name));
      li.addEventListener('keydown', (e) => {
        if (e.target === li && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          loadPreset(preset.name);
        }
      });
      presetList.appendChild(li);
    });
  } catch (error) {
    console.error('Load presets failed:', error);
  }
}
export { loadPresets };

/** Delete a preset; the toast offers an undo instead of asking first. */
async function deletePreset(preset) {
  try {
    const presets = (await storageAdapter.getItem('presets')) || [];
    const index = presets.findIndex((p) => p.name === preset.name);
    if (index === -1) {
      return;
    }
    const [removed] = presets.splice(index, 1);
    await storageAdapter.setItem('presets', presets);
    loadPresets();
    showToast(`プリセット「${preset.name}」を削除しました。`, {
      duration: 6000,
      actionLabel: '元に戻す',
      onAction: async () => {
        const current = (await storageAdapter.getItem('presets')) || [];
        if (!current.some((p) => p.name === removed.name)) {
          current.splice(Math.min(index, current.length), 0, removed);
          await storageAdapter.setItem('presets', current);
          loadPresets();
        }
      },
    });
  } catch (error) {
    console.error('Delete preset failed:', error);
    showToast('プリセットを削除できませんでした。', { kind: 'error' });
  }
}

function presetEntries(preset) {
  const entries = Array.isArray(preset.videos) ? preset.videos : preset.videoIds || [];
  return entries.map((entry) => (typeof entry === 'string' ? { id: entry } : entry));
}

let _createTile;

async function loadPreset(name) {
  try {
    const preset = await storageAdapter.loadPreset(name);
    if (!preset) {
      return;
    }

    const replaceTiles = (items) => {
      state.isRestoring = true;
      try {
        clearAllTiles();
        for (const { id, options } of items) {
          _createTile(id, options);
        }
      } finally {
        state.isRestoring = false;
        persistVideos();
      }
    };
    const entries = presetEntries(preset);
    const previous = snapshotTiles(videos);
    replaceTiles(entries.map((entry) => ({ id: entry.id, options: entry })));
    showToast(
      `プリセット「${preset.name}」を読み込みました（${entries.length} 本）。`,
      previous.length
        ? { duration: 8000, actionLabel: '元に戻す', onAction: () => replaceTiles(previous) }
        : {}
    );
  } catch (error) {
    console.error('Load preset failed:', error);
    showToast('プリセットを読み込めませんでした。', { kind: 'error' });
  }
}

/**
 * @param {string} text
 * @param {'idle'|'ok'|'error'} [stateName]
 */
function setQuotaInfo(text, stateName = 'idle') {
  quotaInfo.textContent = text;
  quotaInfo.dataset.state = stateName;
}

function updateApiKeyStatus() {
  const hasKey = !!youtubeApiKey;
  deleteApiKeyBtn.disabled = !hasKey;
  checkQuotaBtn.disabled = !hasKey;
  document.body.classList.toggle('has-api-key', hasKey);
  setQuotaInfo(hasKey ? 'クォータ: 未確認' : 'クォータ: API キー未設定');
}

async function checkQuota() {
  if (!youtubeApiKey) {
    setQuotaInfo('クォータ: API キー未設定');
    return;
  }

  setQuotaInfo('クォータ: 確認中…');
  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=id&q=test&type=video&maxResults=1&key=${youtubeApiKey}`;
    const response = await fetch(url);

    if (response.status === 403 || response.status === 400) {
      const data = await response.json().catch(() => ({}));
      const reason = data?.error?.errors?.[0]?.reason;
      if (reason === 'quotaExceeded') {
        setQuotaInfo('クォータ: 本日の上限に達しています', 'error');
      } else if (reason === 'keyInvalid' || reason === 'badRequest') {
        setQuotaInfo('クォータ: API キーが無効です', 'error');
      } else {
        setQuotaInfo(`クォータ: エラー (${reason || response.status})`, 'error');
      }
    } else if (response.ok) {
      const quotaUsed = response.headers.get('x-quota-used');
      const quotaLimit = response.headers.get('x-quota-limit');
      setQuotaInfo(
        quotaUsed && quotaLimit ? `クォータ: ${quotaUsed}/${quotaLimit}` : 'クォータ: 利用可能',
        'ok'
      );
    } else {
      setQuotaInfo(`クォータ: 確認できませんでした (${response.status})`, 'error');
    }
  } catch (error) {
    console.error('Quota check failed:', error);
    setQuotaInfo('クォータ: 確認できませんでした', 'error');
  }
}

async function initializeApiKey(refreshDescriptions) {
  const storedKey = await storageAdapter.getItem('youtubeApiKey');
  if (storedKey) {
    setYoutubeApiKey(storedKey);
    apiKeyInput.value = storedKey;
  }
  updateApiKeyStatus();
  refreshDescriptions();
  if (youtubeApiKey) {
    checkQuota();
  }
}
export { initializeApiKey };

/**
 * Set up search, preset, and API key event listeners.
 * @param {object} deps - External dependencies
 * @param {Function} deps.createTile - Creates a video tile
 * @param {Function} deps.refreshDescriptions - Refreshes all tile descriptions
 */
export function initSearch(deps) {
  _createTile = deps.createTile;

  let apiKeyRefreshTimer;
  apiKeyInput.addEventListener('input', () => {
    setYoutubeApiKey(apiKeyInput.value.trim() || null);
    storageAdapter.setItem('youtubeApiKey', youtubeApiKey);
    updateApiKeyStatus();
    if (apiKeyRefreshTimer) {
      clearTimeout(apiKeyRefreshTimer);
    }
    apiKeyRefreshTimer = setTimeout(() => {
      deps.refreshDescriptions();
    }, 600);
  });

  const applyApiKey = (key) => {
    setYoutubeApiKey(key);
    apiKeyInput.value = key || '';
    storageAdapter.setItem('youtubeApiKey', key);
    updateApiKeyStatus();
    deps.refreshDescriptions();
  };
  deleteApiKeyBtn.addEventListener('click', () => {
    const previous = youtubeApiKey;
    applyApiKey(null);
    showToast('API キーを削除しました。', {
      duration: 6000,
      actionLabel: '元に戻す',
      onAction: () => applyApiKey(previous),
    });
  });

  presetNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveCurrentPreset(presetNameInput.value.trim());
    }
  });

  checkQuotaBtn.addEventListener('click', async () => {
    await checkQuota();
  });

  savePresetBtn.addEventListener('click', () => {
    const name = presetNameInput.value.trim();
    saveCurrentPreset(name);
  });
}
