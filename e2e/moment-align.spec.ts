import { test, expect, Page } from '@playwright/test';

// A stand-in player that keeps time. Like YouTube, it reports a seek made while paused only
// after the new part has loaded; here that is when it plays again.
// The first letter of the ID sets the length: S = 60 s.
const PLAYER_HTML = `<!doctype html><script>
const q = new URLSearchParams(location.search);
const s = { id: location.pathname.split('/').pop(), time: 0, state: 5, rate: 1, seeks: 0 };
const duration = s.id[0] === 'S' ? 60 : 3000;
window.player = s;
const report = () => parent.postMessage(JSON.stringify({ event: 'infoDelivery',
  info: { currentTime: s.loading ? undefined : s.time, playerState: s.state, duration } }), '*');
addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.event !== 'command') return;
  if (m.func === 'playVideo') { s.state = 1; s.loading = false; }
  if (m.func === 'pauseVideo') s.state = 2;
  if (m.func === 'seekTo') { s.time = Math.min(duration, Math.max(0, m.args[0])); s.seeks++;
    s.loading = s.state !== 1; }
  if (m.func === 'setPlaybackRate') s.rate = m.args[0];
  report();
});
setInterval(() => { if (s.state === 1) s.time += 0.1 * s.rate;
  if (s.time >= duration) { s.time = duration; s.state = 0; } report(); }, 100);
</script>`;

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const C = 'CCCCCCCCCCC';
const SHORT = 'SSSSSSSSSSS';

async function open(page: Page, tiles: object[]) {
  await page.route(/(ytimg|img\.youtube|googlevideo)\.com/, (route) => route.abort());
  await page.route(/youtube\.com\/oembed/, (route) => {
    const id = /v=([\w-]{11})/.exec(decodeURIComponent(route.request().url()))?.[1];
    return route.fulfill({ json: { title: `視点 ${id?.[0]}`, author_name: 'Channel' } });
  });
  await page.route(/youtube\.com\/embed\//, (route) =>
    route.fulfill({ contentType: 'text/html', body: PLAYER_HTML })
  );
  await page.goto('/');
  await page.waitForSelector('body:not(.app-booting)');
  await page.evaluate(async (items) => {
    const { createTile } = await import('/scripts/player.js');
    items.forEach((item: any) => createTile(item.id, item));
  }, tiles);
  await expect.poll(async () => (await players(page)).length).toBe(tiles.length);
}

async function players(page: Page) {
  const result: { id: string; time: number; state: number; seeks: number }[] = [];
  for (const handle of await page.locator('.tile iframe').elementHandles()) {
    const frame = await handle.contentFrame();
    const state = await frame?.evaluate(() => (window as any).player).catch(() => null);
    if (state) result.push(state);
  }
  return result;
}

const tileState = (page: Page) =>
  page.evaluate(async () => {
    const { videos } = await import('/scripts/state.js');
    return videos.map((v: any) => [v.syncGroupId, v.offsetMs, v.hold || null]);
  });

/** Seek one tile with its own seek bar, once the bar knows the length of the video. */
async function seekTile(page: Page, index: number, time: number) {
  const bar = page.locator('.tile-seek').nth(index);
  await expect.poll(async () => Number(await bar.getAttribute('max'))).toBeGreaterThan(100);
  await bar.evaluate((el, value) => {
    (el as HTMLInputElement).value = String(value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, time);
}

const gap = async (page: Page) => {
  const [a, b] = await players(page);
  return a.time - b.time;
};

test('lining up by hand keeps the difference, survives a leader change and can be undone', async ({
  page,
}) => {
  await open(page, [{ id: A }, { id: B }, { id: C, syncGroupId: 'A' }]);
  await page.click('#alignToggle');
  await seekTile(page, 0, 1000);
  await seekTile(page, 1, 400);
  await expect.poll(() => gap(page)).toBeCloseTo(600, 1);
  await page.locator('.align-row').nth(1).getByRole('button', { name: '+1 秒' }).first().click();
  await page.locator('.align-row').nth(2).getByRole('checkbox').uncheck();
  await expect(page.locator('.align-row').nth(1).locator('.align-time')).toHaveText('6:41.0');
  await page.click('#alignApply');

  // C stays in group A, so the aligned pair gets another group.
  expect(await tileState(page)).toEqual([
    ['B', 0, null],
    ['B', -599000, null],
    ['A', 0, null],
  ]);
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page))[1].time).toBeGreaterThan(402);
  expect(Math.abs((await gap(page)) - 599)).toBeLessThan(0.6);

  // The other tile leads now: the pair must not jump.
  await page.evaluate(async () => {
    const { videos, SYNC_SETTINGS } = await import('/scripts/state.js');
    SYNC_SETTINGS.leaderMode = 'manual';
    SYNC_SETTINGS.leaderId = videos[1].tileId;
  });
  await page.waitForTimeout(1200);
  const [a, b] = await players(page);
  expect(Math.abs(a.time - b.time - 599)).toBeLessThan(0.6);
  expect(b.time).toBeGreaterThan(402);

  // Seeking a tile that has an offset moves the pair to the same moment.
  await seekTile(page, 1, 100);
  await expect.poll(async () => (await players(page))[0].time).toBeLessThan(705);
  expect(Math.abs((await gap(page)) - 599)).toBeLessThan(0.6);

  await page.getByRole('button', { name: '元に戻す' }).click();
  expect(await tileState(page)).toEqual([
    [null, 0, null],
    [null, 0, null],
    ['A', 0, null],
  ]);
});

test('a tile outside its range waits without repeated seeks and rejoins when played', async ({
  page,
}) => {
  // B starts 100 s after A.
  await open(page, [
    { id: B, syncGroupId: 'A', offsetMs: -100000 },
    { id: A, syncGroupId: 'A' },
  ]);
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await tileState(page))[0][2]).toBe('before');
  await page.waitForTimeout(1500);
  let [b, a] = await players(page);
  expect([b.time, a.state]).toEqual([0, 1]);
  expect(b.state).not.toBe(1);
  expect(a.time).toBeLessThan(10);
  expect(b.seeks).toBeLessThan(2);
  await expect(page.locator('.tile-flag-hold').first()).toHaveText('開始前');

  // A reaches the moment on its own: B is offered, not started.
  await page.evaluate(async () => {
    const { videos } = await import('/scripts/state.js');
    const { sendCommand } = await import('/scripts/player.js');
    sendCommand(videos[1].iframe, 'seekTo', [130, true]);
  });
  await expect.poll(async () => (await tileState(page))[0][2]).toBe('ready');
  expect((await players(page))[0].state).not.toBe(1);
  await page.evaluate(async () => {
    const { videos } = await import('/scripts/state.js');
    const { sendCommand } = await import('/scripts/player.js');
    sendCommand(videos[0].iframe, 'playVideo');
  });
  await expect.poll(async () => (await players(page))[0].time).toBeGreaterThan(29);
  [b, a] = await players(page);
  expect(a.time).toBeGreaterThan(129);
  expect(Math.abs(a.time - b.time - 100)).toBeLessThan(1.1);
});

test('a finished tile stays stopped while the others go on', async ({ page }) => {
  await open(page, [
    { id: SHORT, syncGroupId: 'A' },
    { id: A, syncGroupId: 'A' },
  ]);
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page))[1].state).toBe(1);
  await seekTile(page, 1, 200);
  await expect.poll(async () => (await tileState(page))[0][2]).toBe('after');
  await page.waitForTimeout(1200);
  const [short, a] = await players(page);
  expect(short.state).not.toBe(1);
  expect(a.time).toBeGreaterThan(200);
});

test('escape leaves the alignment without changing offsets and resumes playback', async ({
  page,
}) => {
  await open(page, [{ id: A }, { id: B }]);
  await page.click('#playPauseToggle');
  await expect.poll(async () => (await players(page)).map((p) => p.state)).toEqual([1, 1]);
  await page.click('#alignToggle');
  await expect.poll(async () => (await players(page)).map((p) => p.state)).toEqual([2, 2]);
  await page.keyboard.press('Escape');
  await expect(page.locator('#alignPanel')).toBeHidden();
  await expect.poll(async () => (await players(page)).map((p) => p.state)).toEqual([1, 1]);
  expect(await tileState(page)).toEqual([
    [null, 0, null],
    [null, 0, null],
  ]);
});

test('lining up a waiting tile clears its waiting mark', async ({ page }) => {
  await open(page, [
    { id: B, syncGroupId: 'A', offsetMs: -100000 },
    { id: A, syncGroupId: 'A' },
  ]);
  const mark = page.locator('.tile-flag-hold').first();
  await page.click('#playPauseToggle');
  await expect(mark).toHaveText('開始前');
  await page.click('#alignToggle');
  await seekTile(page, 0, 500);
  await seekTile(page, 1, 700);
  await page.click('#alignApply');
  expect((await tileState(page))[0][2]).toBe(null);
  await expect(mark).toBeHidden();
});
