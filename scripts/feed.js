import { parseFeed } from './rss-parser.js';
import { rankFeed } from './feed-engine.js';
import { storageAdapter } from './storage.js';
import { showToast } from './ui.js';
import { isDialogOpen } from './dialog.js';

const blankProfile = (name = 'マイフィード') => ({
  id: crypto.randomUUID(),
  name,
  sources: [],
  includeKeywords: [],
  excludeKeywords: [],
  excludeChannels: [],
  channelWeights: {},
  freshness: 40,
  history: {},
});
const words = (value) => [
  ...new Set(
    value
      .split(/[,、\n]/)
      .map((v) => v.trim())
      .filter(Boolean)
  ),
];

/**
 * @param {object} deps
 * @param {Function} deps.createTile
 * @param {Function} deps.hasVideo
 * @param {(videoId: string) => boolean} [deps.queueVideo] - Append to the active tile's queue.
 */
export function initFeed({ createTile, hasVideo, queueVideo }) {
  const el = (id) => document.getElementById(id);
  const open = el('feedOpen'),
    tray = el('feedTray'),
    close = el('feedClose');
  const form = el('feedForm'),
    input = el('feedInput'),
    status = el('feedStatus'),
    results = el('feedResults');
  const selector = el('feedProfile'),
    columns = el('feedColumns'),
    settings = el('feedSettings');
  const edit = el('feedEditToggle');
  const setStatus = (text, state = 'idle') => {
    status.textContent = text;
    status.dataset.state = state;
  };
  let profiles = [],
    activeId,
    revision = 0,
    entries = [],
    saving = Promise.resolve();
  const playing = new Map();
  const owner = new Map();
  const current = () => profiles.find((p) => p.id === activeId);
  const save = () => {
    const snapshot = JSON.parse(JSON.stringify({ profiles, activeId, columns: columns.value }));
    saving = saving.then(() => storageAdapter.setItem('feedProfiles', snapshot));
    return saving;
  };
  function drawProfiles() {
    selector.replaceChildren();
    for (const profile of profiles) {
      const option = document.createElement('option');
      option.value = profile.id;
      option.textContent = profile.name;
      selector.append(option);
    }
    selector.value = activeId;
  }
  function fillSettings() {
    const p = current();
    el('profileName').value = p.name;
    el('profileSources').value = p.sources.join('\n');
    el('profileInclude').value = p.includeKeywords.join(', ');
    el('profileExclude').value = p.excludeKeywords.join(', ');
    el('profileExcludeChannels').value = p.excludeChannels.join(', ');
    el('profileWeights').setCustomValidity('');
    el('profileWeights').value = Object.entries(p.channelWeights)
      .map(([id, weight]) => `${id}=${weight}`)
      .join('\n');
    el('profileFreshness').value = p.freshness;
    el('feedDeleteProfile').disabled = profiles.length <= 1;
  }
  function setColumns() {
    results.style.setProperty(
      '--feed-columns',
      columns.value === 'auto'
        ? 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))'
        : `repeat(${Number(columns.value)}, minmax(0, 1fr))`
    );
  }
  function show() {
    tray.hidden = false;
    document.body.classList.add('feed-open');
    open.setAttribute('aria-expanded', 'true');
    input.focus();
  }
  function hide() {
    tray.hidden = true;
    document.body.classList.remove('feed-open');
    open.setAttribute('aria-expanded', 'false');
    window.setTimeout(() => {
      if (tray.hidden) {
        const target = open.getClientRects().length ? open : document.getElementById('sidebarOpen');
        target?.focus();
      }
    }, 300);
  }
  function renderEmpty() {
    const p = current();
    const box = document.createElement('div');
    box.className = 'feed-empty';
    const heading = document.createElement('h3');
    const body = document.createElement('p');
    if (!p?.sources.length) {
      heading.textContent = 'フィードに登録元を追加しましょう';
      body.textContent =
        'チャンネル ID（UC…）、@ハンドル、チャンネルや再生リストの URL を上の欄に入力して「登録して更新」を押すと、新着動画がここに並びます。';
    } else {
      heading.textContent = '表示できる動画がありません';
      body.textContent =
        '除外キーワードや除外チャンネルの条件で、すべて非表示になっている可能性があります。「条件を編集」で見直せます。';
    }
    box.append(heading, body);
    results.append(box);
  }
  // Each card registers how to refresh its "added" state.
  let cardUpdates = [];
  document.addEventListener('holosync:tiles-changed', () => cardUpdates.forEach((fn) => fn()));
  function render() {
    results.replaceChildren();
    cardUpdates = [];
    const ranked = rankFeed(entries, current());
    if (!ranked.length && !status.dataset.state?.startsWith('loading')) {
      renderEmpty();
    }
    for (const entry of ranked) {
      const card = document.createElement('article');
      card.className = 'feed-card';
      const img = document.createElement('img');
      img.src = entry.thumbnail;
      img.alt = '';
      img.loading = 'lazy';
      const details = document.createElement('div');
      details.className = 'feed-card-details';
      const title = document.createElement('strong');
      title.textContent = entry.title || entry.videoId;
      const meta = document.createElement('p');
      const date = new Date(entry.published);
      meta.textContent = [
        entry.channelTitle,
        Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('ja-JP'),
      ]
        .filter(Boolean)
        .join(' · ');
      const reason = document.createElement('div');
      reason.className = 'feed-reason';
      for (const text of entry.reasons) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = text;
        reason.append(chip);
      }
      const actions = document.createElement('div');
      actions.className = 'feed-card-actions';
      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'btn btn-primary btn-sm';
      add.textContent = '追加';
      add.setAttribute('aria-label', `${title.textContent}を追加`);
      const queue = document.createElement('button');
      queue.type = 'button';
      queue.className = 'btn btn-sm';
      queue.textContent = 'キューに追加';
      queue.title = '音声マスター（なければ先頭）のタイルで、今の動画の次に再生します';
      queue.setAttribute('aria-label', `${title.textContent}をキューに追加`);
      const updateAdded = () => {
        const added = hasVideo(entry.videoId);
        add.textContent = added ? '追加済み' : '追加';
        add.disabled = added;
        queue.hidden = added;
        if (!added && queue.disabled) {
          queue.textContent = 'キューに追加';
          queue.disabled = false;
        }
      };
      updateAdded();
      cardUpdates.push(updateAdded);
      add.addEventListener('click', () => {
        if (!hasVideo(entry.videoId)) {
          owner.set(entry.videoId, { profileId: activeId, channelId: entry.channelId });
          createTile(entry.videoId);
          showToast(`「${title.textContent}」を追加しました。`);
        }
      });
      queue.addEventListener('click', () => {
        if (queueVideo?.(entry.videoId)) {
          owner.set(entry.videoId, { profileId: activeId, channelId: entry.channelId });
          queue.textContent = 'キュー済み';
          queue.disabled = true;
          showToast(`「${title.textContent}」をキューに追加しました。`);
        } else {
          showToast('キューの追加先になるタイルがありません。先に動画を追加してください。', {
            kind: 'error',
          });
        }
      });
      actions.append(add);
      if (queueVideo) {
        actions.append(queue);
      }
      details.append(title, meta, reason, actions);
      card.append(img, details);
      results.append(card);
    }
  }
  async function refresh(extra = '') {
    const p = current();
    if (!p) {
      return;
    }
    const thisRevision = ++revision;
    const profileId = p.id;
    const sources = [...new Set([...p.sources, ...(extra ? [extra] : [])])];
    form.querySelector('button').disabled = false;
    el('feedRefresh').disabled = false;
    if (!sources.length) {
      entries = [];
      render();
      setStatus('チャンネルや再生リストを入力してください。');
      return;
    }
    if (!window.electronRss) {
      setStatus('フィードの取得はデスクトップアプリで利用できます。', 'error');
      return;
    }
    setStatus('取得中…', 'loading');
    form.querySelector('button').disabled = true;
    el('feedRefresh').disabled = true;
    const responses = await Promise.all(
      sources.map(async (source) => {
        try {
          const response = await window.electronRss.fetch(source);
          if (!response.ok) {
            throw new Error(response.error);
          }
          return { source, entries: parseFeed(response.xml) };
        } catch (error) {
          return { source, error: error.message || '取得失敗' };
        }
      })
    );
    if (thisRevision !== revision || activeId !== profileId) {
      return;
    }
    form.querySelector('button').disabled = false;
    el('feedRefresh').disabled = false;
    const good = responses.filter((r) => !r.error),
      failed = responses.filter((r) => r.error);
    if (extra && good.some((r) => r.source === extra) && !p.sources.includes(extra)) {
      p.sources.push(extra);
      input.value = '';
      fillSettings();
      await save();
      if (thisRevision !== revision || activeId !== profileId) {
        return;
      }
    }
    entries = good.flatMap((r) => r.entries);
    const count = rankFeed(entries, current()).length;
    setStatus(
      failed.length
        ? `${count}件表示。取得失敗: ${failed.map((f) => `${f.source}: ${f.error}`).join(' / ')}`
        : count
          ? `${count}件の動画`
          : '動画が見つかりませんでした。',
      failed.length ? 'error' : 'idle'
    );
    render();
  }
  open.addEventListener('click', () => (tray.hidden ? show() : hide()));
  close.addEventListener('click', hide);
  document.addEventListener(
    'keydown',
    (event) => {
      if (isDialogOpen()) {
        return;
      }
      const editable = event.target.closest('input, textarea, select, [contenteditable="true"]');
      if (
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') ||
        (event.key === '/' && !editable)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        show();
      } else if (event.key === 'Escape' && !tray.hidden && !document.fullscreenElement) {
        event.preventDefault();
        event.stopImmediatePropagation();
        hide();
      }
    },
    true
  );
  columns.addEventListener('change', () => {
    setColumns();
    save();
  });
  selector.addEventListener('change', () => {
    activeId = selector.value;
    entries = [];
    fillSettings();
    save();
    refresh();
  });
  el('feedNewProfile').addEventListener('click', () => {
    const p = blankProfile('新しいプロファイル');
    profiles.push(p);
    activeId = p.id;
    revision++;
    form.querySelector('button').disabled = false;
    el('feedRefresh').disabled = false;
    setStatus('チャンネルや再生リストを入力してください。');
    entries = [];
    drawProfiles();
    fillSettings();
    render();
    settings.hidden = false;
    edit.setAttribute('aria-expanded', 'true');
    el('profileName').focus();
    save();
  });
  const setSettingsOpen = (openSettings) => {
    settings.hidden = !openSettings;
    edit.setAttribute('aria-expanded', String(openSettings));
    if (openSettings) {
      fillSettings();
      el('profileName').focus();
    }
  };
  edit.addEventListener('click', () => setSettingsOpen(settings.hidden));
  el('feedSettingsClose')?.addEventListener('click', () => {
    setSettingsOpen(false);
    edit.focus();
  });
  el('profileWeights').addEventListener('input', () => el('profileWeights').setCustomValidity(''));
  settings.addEventListener('submit', (event) => {
    event.preventDefault();
    const p = current();
    const weightRows = el('profileWeights')
      .value.split('\n')
      .map((row) => row.trim())
      .filter(Boolean)
      .map((row) => row.split('=').map((part) => part.trim()));
    if (
      weightRows.some(
        ([id, value, extra]) =>
          !/^UC[\w-]{22}$/.test(id) ||
          !value ||
          extra !== undefined ||
          !Number.isFinite(Number(value)) ||
          Number(value) < 0 ||
          Number(value) > 5
      )
    ) {
      el('profileWeights').setCustomValidity(
        '1 行に「チャンネル ID=重み（0〜5）」の形で入力してください。'
      );
      el('profileWeights').reportValidity();
      return;
    }
    p.name = el('profileName').value.trim();
    if (!p.name) {
      return;
    }
    p.sources = words(el('profileSources').value);
    p.includeKeywords = words(el('profileInclude').value);
    p.excludeKeywords = words(el('profileExclude').value);
    p.excludeChannels = words(el('profileExcludeChannels').value);
    p.channelWeights = Object.fromEntries(weightRows.map(([id, value]) => [id, Number(value)]));
    p.freshness = Number(el('profileFreshness').value);
    drawProfiles();
    setSettingsOpen(false);
    save();
    refresh();
  });
  el('feedDeleteProfile').addEventListener('click', () => {
    if (profiles.length <= 1) {
      return;
    }
    const index = profiles.findIndex((p) => p.id === activeId);
    const [removed] = profiles.splice(index, 1);
    activeId = profiles[0].id;
    entries = [];
    drawProfiles();
    fillSettings();
    setSettingsOpen(false);
    save();
    refresh();
    showToast(`プロファイル「${removed.name}」を削除しました。`, {
      duration: 6000,
      actionLabel: '元に戻す',
      onAction: () => {
        profiles.splice(Math.min(index, profiles.length), 0, removed);
        activeId = removed.id;
        entries = [];
        drawProfiles();
        fillSettings();
        save();
        refresh();
      },
    });
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const source = input.value.trim();
    if (source) {
      refresh(source);
    } else {
      refresh();
    }
  });
  el('feedRefresh').addEventListener('click', () => refresh());
  el('copyTransferBookmark').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(
        "javascript:location.href='holosync://add?url='+encodeURIComponent(location.href)"
      );
      showToast(
        'コピーしました。ブラウザで新しいブックマークを作り、URL 欄に貼り付けてください。',
        {
          duration: 6000,
        }
      );
    } catch {
      showToast('コピーできませんでした。クリップボードへのアクセスを許可してください。', {
        kind: 'error',
      });
    }
  });
  document.addEventListener('holosync:playback', (event) => {
    const { videoId, tileId, state } = event.detail;
    const now = Date.now();
    const info = owner.get(videoId);
    if (!info) {
      return;
    }
    const tracking = playing.get(tileId);
    if (state === 1 && !tracking) {
      playing.set(tileId, { videoId, since: now });
    } else if (tracking && (state !== 1 || tracking.videoId !== videoId)) {
      playing.delete(tileId);
    }
    if (state === 1 && tracking?.videoId === videoId && now - tracking.since >= 10000) {
      const p = profiles.find((item) => item.id === info.profileId);
      if (p && info.channelId) {
        p.history[info.channelId] = (p.history[info.channelId] || 0) + 1;
        save();
      }
      playing.delete(tileId);
      owner.delete(videoId);
    }
  });
  (async () => {
    const stored = await storageAdapter.getItem('feedProfiles');
    profiles =
      Array.isArray(stored?.profiles) && stored.profiles.length
        ? stored.profiles.map((p) => ({
            ...blankProfile(),
            ...p,
            sources: Array.isArray(p.sources) ? p.sources : [],
            includeKeywords: Array.isArray(p.includeKeywords) ? p.includeKeywords : [],
            excludeKeywords: Array.isArray(p.excludeKeywords) ? p.excludeKeywords : [],
            excludeChannels: Array.isArray(p.excludeChannels) ? p.excludeChannels : [],
            channelWeights: p.channelWeights || {},
            history: p.history || {},
          }))
        : [blankProfile()];
    activeId = profiles.some((p) => p.id === stored?.activeId) ? stored.activeId : profiles[0].id;
    columns.value = ['auto', '1', '2', '3', '4', '5', '6'].includes(stored?.columns)
      ? stored.columns
      : 'auto';
    drawProfiles();
    fillSettings();
    setColumns();
    if (current().sources.length) {
      refresh();
    } else {
      render();
    }
  })();
}
