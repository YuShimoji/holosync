/**
 * @file scripts/input.js
 * @brief Unified smart input: URL paste + keyword search in one field.
 */
import { hasVideo, youtubeApiKey } from './state.js';
import { storageAdapter } from './storage.js';
import { createTile } from './player.js';
import { parseYouTubeId, parsePlaylistId, parseStartSeconds } from './youtube-url.js';
import { fetchPlaylistItems } from './search.js';
import { parseFeed } from './rss-parser.js';
import { parseChannelInput, addChannel } from './channel.js';
import { onVideosChanged } from './fitmode.js';
import { showToast } from './ui.js';

// ── DOM References ─────────────────────────────────────────

const urlAddInput = document.getElementById('urlAddInput');
const composerClear = document.getElementById('composerClear');
const urlAddQueue = document.getElementById('urlAddQueue');
const urlPreviewList = document.getElementById('urlPreviewList');
const urlAddBar = document.getElementById('urlAddBar');
const urlAddCount = document.getElementById('urlAddCount');
const urlAddSubmit = document.getElementById('urlAddSubmit');
const urlAddSelectAll = document.getElementById('urlAddSelectAll');
const urlAddDeselectAll = document.getElementById('urlAddDeselectAll');
const addError = document.getElementById('addError');
const searchFilters = document.getElementById('searchFilters');
const sbLoading = document.getElementById('sbLoading');
const sbDuration = document.getElementById('sbDuration');
const sbOrder = document.getElementById('sbOrder');
const sbType = document.getElementById('sbType');
const searchHistoryEl = document.getElementById('searchHistory');

// Onboarding
const loadDemoBtn = document.getElementById('loadDemoBtn');
const dropHint = document.getElementById('dropHint');

// D&D targets
const gridEl = document.getElementById('grid');
const contentEl = document.getElementById('content');

// ── Preview State ──────────────────────────────────────────

// Map<videoId, { videoId, title, author, thumbUrl, checked, isDuplicate, playlistId?, isSearch? }>
const previewMap = new Map();
const pendingPlaylists = new Set();
let debounceTimer = null;
let lastSearchQuery = '';
let previewRevision = 0;
let searchHistory = [];
let historyLoaded = false;
let historyLoadPromise = null;
let historyWrites = Promise.resolve();

// ── Notice ─────────────────────────────────────────────────

/**
 * Show a message under the composer input.
 * @param {string} message
 * @param {{kind?: 'info'|'error', action?: {label: string, onClick: Function}}} [options]
 */
function showNotice(message, { kind = 'info', action } = {}) {
  addError.replaceChildren(document.createTextNode(message));
  addError.classList.toggle('info', kind === 'info');
  addError.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm';
    btn.textContent = action.label;
    btn.addEventListener('click', action.onClick);
    addError.appendChild(btn);
  }
  addError.hidden = false;
}

function clearNotice() {
  addError.hidden = true;
  addError.replaceChildren();
}

// ── oEmbed Fetch ───────────────────────────────────────────

async function fetchOEmbed(videoId) {
  try {
    const url = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error('Not found');
    }
    const data = await resp.json();
    return {
      title: data.title,
      author: data.author_name,
      thumbUrl: data.thumbnail_url || `https://img.youtube.com/vi/${videoId}/default.jpg`,
    };
  } catch {
    return {
      title: `ID: ${videoId}`,
      author: 'メタデータ取得不可',
      thumbUrl: `https://img.youtube.com/vi/${videoId}/default.jpg`,
    };
  }
}

// ── Playlist RSS Fallback ──────────────────────────────────

async function fetchPlaylistViaRss(playlistId) {
  if (!window.electronRss?.fetch) {
    return null;
  }
  const response = await window.electronRss.fetch(playlistId);
  if (!response?.ok) {
    throw new Error(response?.error || '再生リストを取得できませんでした。');
  }
  return parseFeed(response.xml);
}

// ── YouTube API Search ─────────────────────────────────────

async function searchYouTube(query) {
  if (!youtubeApiKey) {
    throw new Error('API キーが未設定です。');
  }
  const duration = sbDuration?.value || 'any';
  const order = sbOrder?.value || 'relevance';
  const type = sbType?.value || 'video';
  let url =
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=12` +
    `&q=${encodeURIComponent(query)}&order=${order}&key=${youtubeApiKey}`;
  if (duration !== 'any') {
    url += `&videoDuration=${duration}`;
  }
  if (type === 'live') {
    url += '&eventType=live';
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `API エラー（${resp.status}）`);
  }
  const data = await resp.json();
  return (data.items || [])
    .filter((item) => item.id?.videoId)
    .map((item) => ({
      videoId: item.id.videoId,
      title: item.snippet.title,
      author: item.snippet.channelTitle,
      thumbUrl: item.snippet.thumbnails?.medium?.url || '',
      isLive: item.snippet.liveBroadcastContent === 'live',
    }));
}

async function fetchSearchMetadata(results) {
  if (!results.length) {
    return new Map();
  }
  const ids = results.map((item) => item.videoId).join(',');
  const params = new URLSearchParams({
    part: 'contentDetails,statistics',
    id: ids,
    key: youtubeApiKey,
  });
  const response = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params}`);
  if (!response.ok) {
    throw new Error('Metadata unavailable');
  }
  const data = await response.json();
  return new Map((data.items || []).map((item) => [item.id, item]));
}

function formatDuration(duration) {
  if (typeof duration !== 'string') {
    return '';
  }
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
  if (!match || !match.slice(1).some((value) => value !== undefined)) {
    return '';
  }
  const seconds =
    Number(match[1] || 0) * 86400 +
    Number(match[2] || 0) * 3600 +
    Number(match[3] || 0) * 60 +
    Number(match[4] || 0);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

async function loadSearchHistory() {
  if (!historyLoaded) {
    historyLoadPromise ||= storageAdapter.getSearchHistory();
    searchHistory = await historyLoadPromise;
    historyLoaded = true;
  }
  return searchHistory;
}

function saveHistory() {
  const snapshot = [...searchHistory];
  historyWrites = historyWrites.then(() => storageAdapter.saveSearchHistory(snapshot));
}

function renderSearchHistory() {
  searchHistoryEl.replaceChildren();
  if (
    !searchHistory.length ||
    (document.activeElement !== urlAddInput && !searchHistoryEl.contains(document.activeElement))
  ) {
    searchHistoryEl.hidden = true;
    return;
  }
  for (const query of searchHistory) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'search-history-item';
    button.textContent = query;
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => {
      urlAddInput.value = query;
      searchHistoryEl.hidden = true;
      clearTimeout(debounceTimer);
      lastSearchQuery = '';
      previewRevision++;
      parseAndPreview();
    });
    searchHistoryEl.appendChild(button);
  }
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'search-history-clear';
  clear.textContent = '検索履歴をクリア';
  clear.addEventListener('mousedown', (event) => event.preventDefault());
  clear.addEventListener('click', () => {
    searchHistory = [];
    saveHistory();
    renderSearchHistory();
  });
  searchHistoryEl.appendChild(clear);
  searchHistoryEl.hidden = false;
}

async function rememberSearch(query) {
  await loadSearchHistory();
  searchHistory = [query, ...searchHistory.filter((item) => item !== query)].slice(0, 5);
  saveHistory();
}

// ── Classify Input ─────────────────────────────────────────

function classifyInput(text) {
  const lines = text
    .split(/[\n\r]+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const urls = [];
  const playlists = [];
  const channels = [];
  const unsupportedUrls = [];
  let searchQuery = null;

  for (const line of lines) {
    const vid = parseYouTubeId(line);
    if (vid) {
      urls.push({ line, videoId: vid, startSeconds: parseStartSeconds(line) });
      continue;
    }
    const plId = parsePlaylistId(line);
    if (plId) {
      playlists.push({ line, playlistId: plId });
      continue;
    }
    const ch = parseChannelInput(line);
    if (ch) {
      channels.push({ line, channel: ch });
      continue;
    }
    if (/^(?:https?:\/\/|www\.|(?:[a-z]+\.)?youtube\.com\/|youtu\.be\/)/i.test(line)) {
      unsupportedUrls.push(line);
      continue;
    }
    // Not a URL — treat as search query (use first non-URL line)
    if (!searchQuery) {
      searchQuery = line;
    }
  }

  return { urls, playlists, channels, unsupportedUrls, searchQuery, isMultiLine: lines.length > 1 };
}

// ── Parse & Preview ────────────────────────────────────────

async function parseAndPreview() {
  const revision = ++previewRevision;
  const text = urlAddInput.value;
  const { urls, playlists, channels, unsupportedUrls, searchQuery, isMultiLine } =
    classifyInput(text);
  if (unsupportedUrls.length) {
    showNotice(
      'この URL は認識できません。YouTube の動画・再生リスト・チャンネルの URL を入力してください。'
    );
  }

  // Show/hide search filters
  const isSearchMode =
    !isMultiLine && !urls.length && !playlists.length && !channels.length && !!searchQuery;
  if (searchFilters) {
    searchFilters.hidden = !isSearchMode;
  }

  // Track current IDs to remove stale entries
  const currentVideoIds = new Set(urls.map((u) => u.videoId));
  const currentPlaylistIds = new Set(playlists.map((p) => p.playlistId));

  // Handle channel URLs
  for (const ch of channels) {
    if (youtubeApiKey) {
      showNotice('チャンネルの URL を検出しました。', {
        action: {
          label: 'このチャンネルを監視',
          onClick: async () => {
            if (await addChannel(ch.line)) {
              clearNotice();
              showToast('チャンネル監視に追加しました。');
            }
          },
        },
      });
    } else {
      showNotice('チャンネルの監視には YouTube Data API キーが必要です（設定タブ）。');
    }
  }

  // The same video may have been edited to another start position.
  for (const { videoId, startSeconds } of urls) {
    const entry = previewMap.get(videoId);
    if (entry) {
      entry.startSeconds = startSeconds;
    }
  }

  // Remove stale entries
  for (const [vid, entry] of previewMap) {
    if (entry.isSearch) {
      // Search results cleared when query changes
      if (searchQuery !== lastSearchQuery) {
        previewMap.delete(vid);
      }
    } else if (entry.playlistId) {
      if (!currentPlaylistIds.has(entry.playlistId)) {
        previewMap.delete(vid);
      }
    } else {
      if (!currentVideoIds.has(vid)) {
        previewMap.delete(vid);
      }
    }
  }

  // Fetch oEmbed for new video IDs
  const newVideoIds = urls.filter((u) => !previewMap.has(u.videoId));
  if (newVideoIds.length > 0) {
    const fetches = newVideoIds.map(async ({ videoId, startSeconds }) => {
      const meta = await fetchOEmbed(videoId);
      const isDuplicate = hasVideo(videoId);
      previewMap.set(videoId, {
        videoId,
        title: meta.title,
        author: meta.author,
        thumbUrl: meta.thumbUrl,
        checked: !isDuplicate,
        isDuplicate,
        startSeconds,
      });
    });
    await Promise.allSettled(fetches);
  }

  // Expand new playlists
  for (const { playlistId: plId } of playlists) {
    let alreadyExpanded = false;
    for (const entry of previewMap.values()) {
      if (entry.playlistId === plId) {
        alreadyExpanded = true;
        break;
      }
    }
    if (alreadyExpanded || pendingPlaylists.has(plId)) {
      continue;
    }
    if (!youtubeApiKey && !window.electronRss?.fetch) {
      showNotice('再生リストの展開には YouTube Data API キーが必要です（設定タブ）。');
      continue;
    }
    pendingPlaylists.add(plId);
    renderPreviewList();
    try {
      let usedRss = false;
      if (youtubeApiKey) {
        try {
          const videoIds = await fetchPlaylistItems(plId);
          const fetches = videoIds.map(async (vid) => {
            if (previewMap.has(vid)) {
              return;
            }
            const meta = await fetchOEmbed(vid);
            const isDuplicate = hasVideo(vid);
            previewMap.set(vid, {
              videoId: vid,
              title: meta.title,
              author: meta.author,
              thumbUrl: meta.thumbUrl,
              checked: !isDuplicate,
              isDuplicate,
              playlistId: plId,
            });
          });
          await Promise.allSettled(fetches);
        } catch (apiErr) {
          if (!window.electronRss?.fetch) {
            throw apiErr;
          }
          usedRss = true;
        }
      } else {
        usedRss = true;
      }

      if (usedRss) {
        const rssEntries = await fetchPlaylistViaRss(plId);
        if (!rssEntries?.length) {
          showNotice('再生リストから動画を取得できませんでした。', { kind: 'error' });
        } else {
          for (const item of rssEntries) {
            if (previewMap.has(item.videoId)) {
              continue;
            }
            const isDuplicate = hasVideo(item.videoId);
            previewMap.set(item.videoId, {
              videoId: item.videoId,
              title: item.title || `ID: ${item.videoId}`,
              author: item.channelTitle || '',
              thumbUrl: item.thumbnail,
              checked: !isDuplicate,
              isDuplicate,
              playlistId: plId,
            });
          }
        }
      }
    } catch (err) {
      showNotice(`再生リストを展開できませんでした: ${err.message}`, { kind: 'error' });
    } finally {
      pendingPlaylists.delete(plId);
    }
  }

  // Search mode: keyword search via YouTube API
  if (isSearchMode && searchQuery && searchQuery !== lastSearchQuery) {
    lastSearchQuery = searchQuery;
    // Clear previous search results
    for (const [vid, entry] of previewMap) {
      if (entry.isSearch) {
        previewMap.delete(vid);
      }
    }
    if (youtubeApiKey) {
      if (sbLoading) {
        sbLoading.hidden = false;
      }
      try {
        const results = await searchYouTube(searchQuery);
        if (revision !== previewRevision) {
          return;
        }
        await rememberSearch(searchQuery);
        if (revision !== previewRevision) {
          return;
        }
        for (const r of results) {
          if (previewMap.has(r.videoId)) {
            continue;
          }
          const isDuplicate = hasVideo(r.videoId);
          previewMap.set(r.videoId, {
            videoId: r.videoId,
            title: r.title,
            author: r.author,
            thumbUrl: r.thumbUrl,
            checked: false,
            isDuplicate,
            isSearch: true,
            isLive: r.isLive,
          });
        }
        renderPreviewList();
        updateAddBar();
        try {
          const metadata = await fetchSearchMetadata(results);
          if (revision !== previewRevision) {
            return;
          }
          for (const result of results) {
            const entry = previewMap.get(result.videoId);
            const item = metadata.get(result.videoId);
            if (entry?.isSearch && item) {
              entry.duration = formatDuration(item.contentDetails?.duration);
              const count = item.statistics?.viewCount;
              entry.viewCount =
                typeof count === 'string' && /^\d+$/.test(count)
                  ? Number(count).toLocaleString('ja-JP')
                  : '';
            }
          }
        } catch (_) {
          // Search results remain selectable when metadata is unavailable.
        }
      } catch (err) {
        if (revision !== previewRevision) {
          return;
        }
        showNotice(`検索できませんでした: ${err.message}`, { kind: 'error' });
      } finally {
        if (sbLoading && revision === previewRevision) {
          sbLoading.hidden = true;
        }
      }
    } else {
      showNotice(
        'キーワード検索には YouTube Data API キーが必要です（設定タブ）。URL の貼り付けはキーなしで使えます。'
      );
    }
  } else if (!isSearchMode) {
    // Clear search results when switching back to URL mode
    for (const [vid, entry] of previewMap) {
      if (entry.isSearch) {
        previewMap.delete(vid);
      }
    }
    lastSearchQuery = '';
  }

  if (revision !== previewRevision) {
    return;
  }
  renderPreviewList();
  updateAddBar();
}

function formatStart(seconds) {
  return formatDuration(`PT${seconds}S`);
}

// ── Render Preview List ────────────────────────────────────

function renderPreviewList() {
  urlPreviewList.innerHTML = '';

  for (const plId of pendingPlaylists) {
    const loadingEl = document.createElement('div');
    loadingEl.className = 'url-preview-loading sb-loading';
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    spinner.setAttribute('aria-hidden', 'true');
    loadingEl.append(spinner, `再生リスト ${plId.slice(0, 12)}\u2026 を展開中`);
    urlPreviewList.appendChild(loadingEl);
  }

  for (const [vid, entry] of previewMap) {
    const card = document.createElement('div');
    card.className = 'sb-result-card';
    if (entry.checked) {
      card.classList.add('selected');
    }
    card.dataset.videoId = vid;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'sb-result-check';
    checkbox.checked = entry.checked;
    checkbox.disabled = entry.isDuplicate;
    checkbox.setAttribute('aria-label', `${entry.title} を選択`);
    checkbox.addEventListener('change', () => {
      entry.checked = checkbox.checked;
      card.classList.toggle('selected', checkbox.checked);
      updateAddBar();
    });

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'sb-result-thumb-wrap';
    const thumb = document.createElement('img');
    thumb.className = 'sb-result-thumb';
    thumb.src = entry.thumbUrl;
    thumb.alt = '';
    thumbWrap.appendChild(thumb);
    if (entry.isLive) {
      const live = document.createElement('span');
      live.className = 'sb-live-badge';
      live.textContent = 'LIVE';
      thumbWrap.appendChild(live);
    }

    const info = document.createElement('div');
    info.className = 'sb-result-info';
    const title = document.createElement('div');
    title.className = 'sb-result-title';
    title.textContent = entry.title;
    const author = document.createElement('div');
    author.className = 'sb-result-channel';
    author.textContent = entry.author;
    info.appendChild(title);
    info.appendChild(author);
    const metadata = [
      entry.duration,
      entry.viewCount ? `${entry.viewCount}回視聴` : '',
      entry.startSeconds ? `${formatStart(entry.startSeconds)} から` : '',
    ].filter(Boolean);
    if (metadata.length) {
      const meta = document.createElement('div');
      meta.className = 'sb-result-meta';
      meta.textContent = metadata.join(' · ');
      info.appendChild(meta);
    }

    card.appendChild(checkbox);
    card.appendChild(thumbWrap);
    card.appendChild(info);

    if (entry.isDuplicate) {
      const badge = document.createElement('span');
      badge.className = 'url-preview-duplicate';
      badge.textContent = '追加済み';
      card.appendChild(badge);
      card.classList.add('is-duplicate');
    }

    card.addEventListener('click', (e) => {
      if (e.target.closest('.sb-result-check') || entry.isDuplicate) {
        return;
      }
      checkbox.checked = !checkbox.checked;
      entry.checked = checkbox.checked;
      card.classList.toggle('selected', checkbox.checked);
      updateAddBar();
    });

    urlPreviewList.appendChild(card);
  }
}

// ── Add Bar ────────────────────────────────────────────────

function getSelectedEntries() {
  return [...previewMap.values()].filter((e) => e.checked && !e.isDuplicate);
}

function updateAddBar() {
  const checkedCount = getSelectedEntries().length;
  urlAddBar.hidden = previewMap.size === 0;
  urlAddCount.textContent = `${checkedCount} 件選択中`;
  urlAddSubmit.disabled = checkedCount === 0;
  urlAddSubmit.textContent = checkedCount > 1 ? `${checkedCount} 本を追加` : '追加';
  if (urlAddQueue) {
    // A queue needs at least two videos to step through.
    urlAddQueue.disabled = checkedCount < 2;
  }
  if (composerClear) {
    composerClear.hidden = urlAddInput.value.length === 0;
  }
}

/** Reset the composer to its empty state. */
function resetComposer() {
  previewRevision++;
  clearTimeout(debounceTimer);
  if (sbLoading) {
    sbLoading.hidden = true;
  }
  urlAddInput.value = '';
  previewMap.clear();
  lastSearchQuery = '';
  if (searchFilters) {
    searchFilters.hidden = true;
  }
  clearNotice();
  renderPreviewList();
  updateAddBar();
}

function submitSelected() {
  const selected = getSelectedEntries();
  for (const entry of selected) {
    createTile(entry.videoId, { startSeconds: entry.startSeconds ?? undefined });
  }
  resetComposer();
  if (selected.length > 0) {
    onVideosChanged();
    showToast(`${selected.length} 本の動画を追加しました。`);
  }
}

/** Add the selected videos as one tile that plays them in order. */
function submitSelectedAsQueue() {
  const ids = getSelectedEntries().map((e) => e.videoId);
  if (ids.length < 2) {
    return;
  }
  createTile(ids[0], { queue: ids, queueIndex: 0 });
  resetComposer();
  onVideosChanged();
  showToast(`${ids.length} 本をキューとして 1 つのタイルに追加しました。`);
}

// ── Drag & Drop / Clipboard ────────────────────────────────

async function handleDroppedText(text) {
  if (!text) {
    return 0;
  }
  const lines = text.split(/[\s\n]+/);
  let added = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    const plId = parsePlaylistId(trimmed);
    if (plId && (youtubeApiKey || window.electronRss?.fetch)) {
      try {
        let plVideos = [];
        if (youtubeApiKey) {
          try {
            plVideos = await fetchPlaylistItems(plId);
          } catch (_) {
            if (window.electronRss?.fetch) {
              const rssEntries = await fetchPlaylistViaRss(plId);
              plVideos = (rssEntries || []).map((entry) => entry.videoId);
            }
          }
        } else {
          const rssEntries = await fetchPlaylistViaRss(plId);
          plVideos = (rssEntries || []).map((entry) => entry.videoId);
        }
        if (plVideos.length > 0) {
          for (const vid of plVideos) {
            if (!hasVideo(vid)) {
              createTile(vid);
              added++;
            }
          }
          continue;
        }
      } catch (_) {
        // Fall through to single video ID extraction below.
      }
    }
    const id = parseYouTubeId(trimmed);
    if (id && !hasVideo(id)) {
      createTile(id, { startSeconds: parseStartSeconds(trimmed) ?? undefined });
      added++;
    }
  }
  if (added > 0) {
    onVideosChanged();
  }
  return added;
}

// ── Onboarding ──────────────────────────────────────────────

const DEMO_VIDEOS = [
  'dQw4w9WgXcQ', // Rick Astley - Never Gonna Give You Up
  'jNQXAC9IVRw', // Me at the zoo (first YouTube video)
  '9bZkp7q19f0', // PSY - Gangnam Style
];

// ── Init ────────────────────────────────────────────────────

export function initInput() {
  urlAddInput.addEventListener('focus', async () => {
    await loadSearchHistory();
    renderSearchHistory();
  });
  function hideHistoryOnLeave(event) {
    if (event.relatedTarget !== urlAddInput && !searchHistoryEl.contains(event.relatedTarget)) {
      searchHistoryEl.hidden = true;
    }
  }
  urlAddInput.addEventListener('blur', hideHistoryOnLeave);
  searchHistoryEl.addEventListener('focusout', hideHistoryOnLeave);
  // Unified input with debounced parse/search
  urlAddInput.addEventListener('input', () => {
    previewRevision++;
    lastSearchQuery = '';
    if (sbLoading) {
      sbLoading.hidden = true;
    }
    searchHistoryEl.hidden = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    clearNotice();
    if (composerClear) {
      composerClear.hidden = urlAddInput.value.length === 0;
    }

    const val = urlAddInput.value.trim();
    if (!val) {
      previewMap.clear();
      lastSearchQuery = '';
      if (searchFilters) {
        searchFilters.hidden = true;
      }
      renderPreviewList();
      updateAddBar();
      return;
    }

    debounceTimer = setTimeout(() => parseAndPreview(), 500);
  });

  // Enter adds the selection (or runs the search now); Shift+Enter keeps the newline.
  urlAddInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && urlAddInput.value) {
      e.preventDefault();
      e.stopPropagation();
      resetComposer();
      return;
    }
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) {
      return;
    }
    e.preventDefault();
    if (getSelectedEntries().length > 0) {
      submitSelected();
      return;
    }
    clearTimeout(debounceTimer);
    lastSearchQuery = '';
    parseAndPreview();
  });

  composerClear?.addEventListener('click', () => {
    resetComposer();
    urlAddInput.focus();
  });
  urlAddQueue?.addEventListener('click', submitSelectedAsQueue);

  // Re-search when filters change
  if (sbDuration) {
    sbDuration.addEventListener('change', () => {
      clearTimeout(debounceTimer);
      lastSearchQuery = '';
      previewRevision++;
      parseAndPreview();
    });
  }
  if (sbOrder) {
    sbOrder.addEventListener('change', () => {
      clearTimeout(debounceTimer);
      lastSearchQuery = '';
      previewRevision++;
      parseAndPreview();
    });
  }
  if (sbType) {
    sbType.addEventListener('change', () => {
      clearTimeout(debounceTimer);
      lastSearchQuery = '';
      previewRevision++;
      parseAndPreview();
    });
  }

  // Submit selected videos
  urlAddSubmit.addEventListener('click', () => submitSelected());

  // Select all / deselect all
  urlAddSelectAll.addEventListener('click', () => {
    for (const entry of previewMap.values()) {
      entry.checked = !entry.isDuplicate;
    }
    renderPreviewList();
    updateAddBar();
  });

  urlAddDeselectAll.addEventListener('click', () => {
    for (const entry of previewMap.values()) {
      entry.checked = false;
    }
    renderPreviewList();
    updateAddBar();
  });

  // Demo load
  loadDemoBtn.addEventListener('click', () => {
    let addedCount = 0;
    for (const id of DEMO_VIDEOS) {
      if (!hasVideo(id)) {
        createTile(id);
        addedCount++;
      }
    }
    showToast(
      addedCount > 0
        ? `デモ動画を ${addedCount} 本追加しました。`
        : 'デモ動画はすでに追加されています。'
    );
  });

  // Drop a URL anywhere on the stage (the grid is inside #content, so one
  // handler covers both and the text is only processed once).
  const isExternalDrag = (e) =>
    [...(e.dataTransfer?.types || [])].some((t) => t === 'text/plain' || t === 'text/uri-list');
  contentEl.addEventListener('dragover', (e) => {
    if (!isExternalDrag(e)) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    gridEl.classList.add('drag-over');
    dropHint.hidden = false;
  });
  contentEl.addEventListener('dragleave', (e) => {
    if (!contentEl.contains(e.relatedTarget)) {
      gridEl.classList.remove('drag-over');
      dropHint.hidden = true;
    }
  });
  contentEl.addEventListener('drop', async (e) => {
    if (!isExternalDrag(e)) {
      return;
    }
    e.preventDefault();
    gridEl.classList.remove('drag-over');
    dropHint.hidden = true;
    const text = e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('text/uri-list');
    reportQuickAdd(await handleDroppedText(text));
  });

  // Clipboard paste (Ctrl+V outside input fields)
  document.addEventListener('paste', async (e) => {
    const target = e.target;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
      return;
    }
    const text = e.clipboardData?.getData('text/plain');
    if (!text || !text.split(/\s+/).some((t) => parseYouTubeId(t) || parsePlaylistId(t))) {
      return;
    }
    e.preventDefault();
    reportQuickAdd(await handleDroppedText(text));
  });
}

function reportQuickAdd(added) {
  showToast(
    added > 0 ? `${added} 本の動画を追加しました。` : '追加できる新しい動画はありませんでした。'
  );
}
