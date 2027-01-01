import { test, expect, Page } from '@playwright/test';

// A stand-in player that keeps time, answers commands and reports like the YouTube iframe.
// Video IDs starting with "ERR" fail with error 150.
const PLAYER_HTML = `<!doctype html><script>
const q = new URLSearchParams(location.search);
const s = { id: location.pathname.split('/').pop(), time: Number(q.get('start') || 0),
  state: q.get('autoplay') === '1' ? 1 : 5, rate: 1, muted: false, volume: 100, rates: [] };
window.player = s;
const post = (event, info) => parent.postMessage(JSON.stringify({ event, info }), '*');
const report = () => post('infoDelivery', { currentTime: s.time, playerState: s.state, duration: 600 });
const check = () => { if (s.id.startsWith('ERR')) { s.state = -1; post('onError', 150); } };
addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.event !== 'command') return;
  const [arg] = m.args;
  if (m.func === 'playVideo') s.state = 1;
  if (m.func === 'pauseVideo') s.state = 2;
  if (m.func === 'seekTo') s.time = arg;
  if (m.func === 'mute') s.muted = true;
  if (m.func === 'unMute') s.muted = false;
  if (m.func === 'setVolume') s.volume = arg;
  if (m.func === 'setPlaybackRate') { s.rate = arg; s.rates.push(arg); }
  if (m.func === 'loadVideoById') { s.id = arg; s.time = 0; s.state = 1; check(); }
  report();
});
setInterval(() => { if (s.state === 1) s.time += 0.1 * s.rate; report(); }, 100);
setTimeout(check, 300);
</script>`;

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';
const D = 'DDDDDDDDDDD';
const BROKEN = 'ERRORERROR1';

type Player = {
  id: string;
  time: number;
  state: number;
  rate: number;
  muted: boolean;
  rates: number[];
};

async function open(page: Page, tiles: object[] = []) {
  await page.route(/(ytimg|img\.youtube|googlevideo)\.com/, (route) => route.abort());
  await page.route(/youtube\.com\/oembed/, (route) => {
    const id = /v=([\w-]{11})/.exec(decodeURIComponent(route.request().url()))?.[1];
    return route.fulfill({ json: { title: `Title ${id}`, author_name: 'Channel' } });
  });
  await page.route(/youtube\.com\/embed\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: PLAYER_HTML })
  );
  await page.goto('/');
  await page.waitForSelector('body:not(.app-booting)');
  await addTiles(page, tiles);
}

async function addTiles(page: Page, tiles: object[]) {
  await page.evaluate(async (items) => {
    const { createTile } = await import('/scripts/player.js');
    items.forEach((item: any) => createTile(item.id, item));
  }, tiles);
}

/** Player state per tile, in tile order. */
async function players(page: Page): Promise<Player[]> {
  const result: Player[] = [];
  for (const handle of await page.locator('.tile iframe').elementHandles()) {
    const frame = await handle.contentFrame();
    const state = await frame?.evaluate(() => (window as any).player).catch(() => null);
    if (state) {
      result.push(state);
    }
  }
  return result;
}

const tileIds = (page: Page) =>
  page.locator('.tile').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.videoId));

const waitForPlayers = (page: Page, count: number) =>
  expect.poll(async () => (await players(page)).length).toBe(count);

test('adding or reordering tiles leaves the other videos playing', async ({ page }) => {
  await open(page, [{ id: A }, { id: B }]);
  await waitForPlayers(page, 2);
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page))[1].time).toBeGreaterThan(1);

  const loads: string[] = [];
  page.on('framenavigated', (frame) => loads.push(frame.url()));
  await addTiles(page, [{ id: C }]);
  await waitForPlayers(page, 3);
  await page.evaluate(async () => {
    const { videos } = await import('/scripts/state.js');
    const { syncTileOrderDom } = await import('/scripts/layout.js');
    videos.push(videos.shift());
    syncTileOrderDom();
  });
  expect(await tileIds(page)).toEqual([B, C, A]);
  await page.waitForTimeout(300);
  expect(loads.filter((url) => url.includes('/embed/') && !url.includes(C))).toEqual([]);
  const [b, , a] = await players(page);
  expect([a.state, b.state]).toEqual([1, 1]);
  expect(Math.min(a.time, b.time)).toBeGreaterThan(1);
});

test('mute and speed apply to tiles added later, and mute keeps the audio master', async ({
  page,
}) => {
  await open(page, [{ id: A }, { id: B }]);
  await waitForPlayers(page, 2);
  await page.locator('.tile').first().hover();
  await page.locator('.tile').first().locator('.tile-audio-btn').click();
  await page.getByRole('button', { name: 'この動画だけ聞く' }).click();
  await expect.poll(async () => (await players(page)).map((p) => p.muted)).toEqual([false, true]);

  await page.click('#muteToggle');
  await page.evaluate(() => {
    const speed = document.getElementById('speedAll') as HTMLSelectElement;
    speed.value = '1.5';
    speed.dispatchEvent(new Event('change'));
  });
  await addTiles(page, [{ id: C }]);
  await expect
    .poll(async () => (await players(page)).map((p) => [p.muted, p.rate]))
    .toEqual([
      [true, 1.5],
      [true, 1.5],
      [true, 1.5],
    ]);

  await page.click('#muteToggle');
  await expect
    .poll(async () => (await players(page)).map((p) => p.muted))
    .toEqual([false, true, true]);
});

test('drift correction works around the chosen speed', async ({ page }) => {
  await open(page, [
    { id: A, syncGroupId: 'A' },
    { id: B, syncGroupId: 'A' },
  ]);
  await waitForPlayers(page, 2);
  await page.evaluate(() => {
    const speed = document.getElementById('speedAll') as HTMLSelectElement;
    speed.value = '1.5';
    speed.dispatchEvent(new Event('change'));
  });
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page))[1].time).toBeGreaterThan(1);
  const frame = await (await page.locator('.tile iframe').nth(1).elementHandle())!.contentFrame();
  await frame!.evaluate(() => {
    (window as any).player.rates.length = 0;
    (window as any).player.time += 0.4;
  });
  await expect
    .poll(async () => (await players(page))[1].rates.length, { timeout: 15000 })
    .toBeGreaterThan(1);
  const { rates, rate } = (await players(page))[1];
  expect(rates.every((value) => value > 1.4)).toBe(true);
  expect(rates).toContain(1.5 * 0.95);
  await expect.poll(async () => (await players(page))[1].rate, { timeout: 15000 }).toBe(1.5);
  expect(rate).toBeGreaterThan(1.4);
});

test('removed tiles come back in place with queue and position', async ({ page }) => {
  await open(page, [{ id: A }, { id: B, queue: [B, D], startSeconds: 42 }, { id: C }]);
  await waitForPlayers(page, 3);
  await expect.poll(async () => (await players(page))[1].time).toBe(42);
  const second = page.locator('.tile').nth(1);
  await second.hover();
  await second.locator('.tile-remove').click();
  expect(await tileIds(page)).toEqual([A, C]);
  await page.getByRole('button', { name: '元に戻す' }).click();
  expect(await tileIds(page)).toEqual([A, B, C]);
  await expect(page.locator('.tile').nth(1).locator('.queue-indicator')).toHaveText('1 / 2');
  await expect.poll(async () => (await players(page))[1]?.time).toBe(42);

  await page.click('.toolbar-more-btn');
  await page.click('#removeAllBtn');
  await expect(page.locator('#stageEmpty')).toBeVisible();
  await page.getByRole('button', { name: '元に戻す' }).last().click();
  expect(await tileIds(page)).toEqual([A, B, C]);
});

test('history rows can be added again after removal, deleted and restored', async ({ page }) => {
  await open(page);
  await page.evaluate(
    async ([a, b]) => {
      const { storageAdapter } = await import('/scripts/storage.js');
      await storageAdapter.setItem('watchHistory', [
        { id: a, title: 'First', channel: '', watchedAt: 2, watchedSeconds: 9 },
        { id: b, title: 'Second', channel: '', watchedAt: 1, watchedSeconds: 9 },
      ]);
    },
    [A, B]
  );
  await page.reload();
  const rows = page.locator('.watch-history-item');
  await expect(rows).toHaveCount(2);
  const add = rows.first().locator('.watch-history-add');
  await add.click();
  await expect(add).toBeDisabled();
  await page.locator('.tile').hover();
  await page.locator('.tile-remove').click();
  await expect(add).toBeEnabled();

  await rows.first().locator('.watch-history-remove').click();
  await expect(rows).toHaveCount(1);
  await page.locator('.toast', { hasText: '履歴から' }).getByRole('button').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('First');
  await page.click('#watchHistoryClear');
  await expect(rows).toHaveCount(0);
});

test('composer accepts Shorts, scheme-less URLs and start positions', async ({ page }) => {
  await open(page);
  await page.fill(
    '#urlAddInput',
    `https://www.youtube.com/shorts/${A}\nyoutube.com/watch?v=${B}&t=1m30s\nyoutu.be/${C}?t=5`
  );
  await expect(page.locator('.sb-result-card')).toHaveCount(3);
  await expect(page.locator('#addError')).toBeHidden();
  await expect(page.locator('.sb-result-card').nth(1)).toContainText('1:30 から');
  await page.click('#urlAddSubmit');
  await expect
    .poll(async () => (await players(page)).map((p) => [p.id, p.time, p.state]))
    .toEqual([
      [A, 0, 5],
      [B, 90, 5],
      [C, 5, 5],
    ]);
});

test('queue list jumps, reorders and removes entries', async ({ page }) => {
  await open(page, [{ id: A, queue: [A, B, C], queueIndex: 0 }]);
  await waitForPlayers(page, 1);
  const tile = page.locator('.tile');
  await tile.hover();
  await tile.locator('.tile-info-header').click();
  const names = tile.locator('.tile-queue-name');
  await expect(names).toHaveText([`Title ${A}`, `Title ${B}`, `Title ${C}`]);
  await tile.getByRole('button', { name: '1 つ後へ' }).first().click();
  await expect(names).toHaveText([`Title ${B}`, `Title ${A}`, `Title ${C}`]);
  await expect(tile.locator('.queue-indicator')).toHaveText('2 / 3');
  await expect(tile).toHaveAttribute('data-video-id', A);

  await names.nth(2).click();
  await expect(tile).toHaveAttribute('data-video-id', C);
  await tile.getByRole('button', { name: 'キューから外す' }).nth(2).click();
  await expect(tile).toHaveAttribute('data-video-id', A);
  await tile.getByRole('button', { name: 'キューから外す' }).first().click();
  await expect(tile.locator('.tile-queue')).toHaveCount(0);
  await expect(tile.locator('.tile-queue-bar')).toHaveCount(0);
  await expect(tile).toHaveAttribute('data-video-id', A);
});

test('a video that cannot play explains itself, and a queue moves on', async ({ page }) => {
  await open(page, [{ id: BROKEN }, { id: BROKEN, queue: [BROKEN, B] }]);
  const [single, queued] = [page.locator('.tile').first(), page.locator('.tile').nth(1)];
  await expect(single.locator('.tile-error')).toContainText('再生が許可されていません');
  await expect(queued).toHaveAttribute('data-video-id', B);
  await expect(queued.locator('.tile-error')).toHaveCount(0);
  await single.locator('.tile-error').getByRole('button', { name: 'タイルを削除' }).click();
  await expect(page.locator('.tile')).toHaveCount(1);
});

test('sync explains missing groups and can group every tile', async ({ page }) => {
  await open(page, [{ id: A }, { id: B, startSeconds: 30 }]);
  await waitForPlayers(page, 2);
  await expect(page.locator('#syncChipLabel')).toHaveText('同期なし');
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page)).map((p) => p.state)).toEqual([1, 1]);
  await page.click('#syncAll');
  await page.getByRole('button', { name: 'すべて同期する' }).click();
  await expect(page.locator('.tile[data-sync-group="A"]')).toHaveCount(2);
  await expect(page.locator('#syncChipLabel')).toHaveText('同期 良好');
  const [a, b] = await players(page);
  expect(Math.abs(a.time - b.time)).toBeLessThan(0.5);
});

test('dialogs take focus, close with Escape from a field and block shortcuts', async ({ page }) => {
  await open(page, [{ id: A }]);
  await waitForPlayers(page, 1);
  await page.click('.toolbar-more-btn');
  await page.click('#shareBtn');
  await expect(page.locator('#copyShareBtn')).toBeFocused();
  await page.keyboard.press('f');
  await expect(page.locator('body')).not.toHaveClass(/quick-fit-mode/);
  await page.focus('#shareUrlInput');
  await page.keyboard.press('Escape');
  await expect(page.locator('#shareModal')).not.toHaveClass(/active/);
  await expect(page.locator('.toolbar-more-btn')).toBeFocused();
});

test('composer expands a playlist via RSS without an API key', async ({ page }) => {
  const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><entry><yt:videoId>${A}</yt:videoId><yt:channelId>UC1234567890123456789012</yt:channelId><title>RSS Item A</title><author><name>Ch A</name></author></entry><entry><yt:videoId>${B}</yt:videoId><yt:channelId>UC1234567890123456789012</yt:channelId><title>RSS Item B</title><author><name>Ch A</name></author></entry></feed>`;
  await page.addInitScript((feedXml) => {
    (window as any).electronRss = { fetch: async () => ({ ok: true, xml: feedXml }) };
  }, xml);
  await open(page);
  await page.fill('#urlAddInput', 'https://www.youtube.com/playlist?list=PL123456789012');
  await expect(page.locator('.sb-result-card')).toHaveCount(2);
  await expect(page.locator('#addError')).toBeHidden();
  await expect(page.locator('.sb-result-title').first()).toHaveText('RSS Item A');
  await page.click('#urlAddSubmit');
  await expect(page.locator('.tile')).toHaveCount(2);
});

test('presets preserve sync groups and offsets', async ({ page }) => {
  await open(page, [
    { id: A, syncGroupId: 'A', offsetMs: 0 },
    { id: B, syncGroupId: 'A', offsetMs: 12500 },
  ]);
  await waitForPlayers(page, 2);
  await page.fill('#presetNameInput', 'Synced Pair');
  await page.click('#savePresetBtn');
  await expect(page.locator('.preset-item', { hasText: 'Synced Pair' })).toHaveCount(1);

  await page.click('.toolbar-more-btn');
  await page.click('#removeAllBtn');
  await expect(page.locator('.tile')).toHaveCount(0);

  await page.locator('.preset-item', { hasText: 'Synced Pair' }).click();
  await expect(page.locator('.tile[data-sync-group="A"]')).toHaveCount(2);
  await expect(page.locator('.tile').nth(1).locator('.tile-offset-input')).toHaveValue('12.5');
});
