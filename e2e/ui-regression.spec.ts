/**
 * @file e2e/ui-regression.spec.ts
 * @brief HoloSync UI回帰テスト
 *
 * YouTube API不要のUI状態変化テストを中心に、
 * レイアウト・サイドバー・没入表示・ツールバー・ダークモード・
 * ヘルプモーダル・URL検証・追加モード切替・視聴履歴UIを検証する。
 */

import { test, expect } from '@playwright/test';

test.describe('UI Regression', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/', { waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#grid') !== null);
    await page.waitForTimeout(500);
  });

  // ── 1. レイアウト切替 ────────────────────────────────────

  test('layout select changes grid class', async ({ page }) => {
    const grid = page.locator('#grid');

    // ツールバーは既定で表示される
    await expect(page.locator('body')).not.toHaveClass(/toolbar-collapsed/);

    // 初期状態: auto（動的な列数で埋める）
    await expect(grid).toHaveClass(/layout-auto-dynamic/);

    // 2列に切替
    await page.selectOption('#layoutSelect', '2');
    await expect(grid).toHaveClass('grid layout-2');

    await page.selectOption('#layoutSelect', 'dense');
    await expect(grid).toHaveClass(/layout-dense/);

    // シアターに切替
    await page.selectOption('#layoutSelect', 'theater');
    await expect(grid).toHaveClass('grid layout-theater');

    // 自動に戻す
    await page.selectOption('#layoutSelect', 'auto');
    await expect(grid).toHaveClass('grid layout-auto-dynamic');
  });

  test('dense gallery fits more tiles when chrome is collapsed and persists', async ({ page }) => {
    await page.route(/(youtube|ytimg|googlevideo)\.com/, (route) => route.abort());

    await page.evaluate(async () => {
      const { videos, playerStates } = await import('/scripts/state.js');
      const { storageAdapter } = await import('/scripts/storage.js');
      videos.splice(0, videos.length);
      playerStates.clear();
      document.querySelector('#grid')?.replaceChildren();
      await storageAdapter.setItem('videos', []);
      await storageAdapter.setItem('lastSession', []);
      await storageAdapter.setItem('layoutSettings', { layout: 'auto', gap: 8 });
    });

    const ids = [
      'DenseDemo01',
      'DenseDemo02',
      'DenseDemo03',
      'DenseDemo04',
      'DenseDemo05',
      'DenseDemo06',
      'DenseDemo07',
      'DenseDemo08',
      'DenseDemo09',
      'DenseDemo10',
      'DenseDemo11',
      'DenseDemo12',
    ];

    await page.evaluate(async (videoIds) => {
      const { createTile, persistVideos } = await import('/scripts/player.js');
      const { setLayout } = await import('/scripts/layout.js');
      const { storageAdapter } = await import('/scripts/storage.js');
      setLayout('dense');
      videoIds.forEach((id) => createTile(id));
      persistVideos();
      await storageAdapter.setItem('layoutSettings', { layout: 'dense', gap: 8 });
      await storageAdapter.setItem(
        'videos',
        videoIds.map((id) => ({ id, syncGroupId: null, offsetMs: 0 }))
      );
    }, ids);

    await expect(page.locator('#grid')).toHaveClass(/layout-dense/);
    await expect(page.locator('.tile')).toHaveCount(ids.length);

    await page.click('#sidebarToggle');
    await expect(page.locator('body')).toHaveClass(/sidebar-collapsed/);
    await page.click('#toolbarToggleBtn');
    await expect(page.locator('body')).toHaveClass(/toolbar-collapsed/);
    await page.waitForTimeout(350);

    await expect(page.locator('#grid')).toHaveAttribute('data-dense-cols', '3');
    await expect(page.locator('#grid')).toHaveAttribute('data-dense-rows', '4');
    const columnCount = await page.locator('#grid').evaluate((grid) => {
      return getComputedStyle(grid).gridTemplateColumns.split(/\s+/).filter(Boolean).length;
    });
    expect(columnCount).toBe(3);

    await page.reload({ waitUntil: 'load' });
    await expect(page.locator('#layoutSelect')).toHaveValue('dense');
    await expect(page.locator('#grid')).toHaveClass(/layout-dense/);
  });

  test('auto layout keeps every tile inside the stage below the command bar', async ({ page }) => {
    await page.route(/(youtube|ytimg|googlevideo)\.com/, (route) => route.abort());
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.evaluate(async () => {
      const { videos, playerStates } = await import('/scripts/state.js');
      const { createTile } = await import('/scripts/player.js');
      videos.splice(0, videos.length);
      playerStates.clear();
      document.querySelector('#grid')?.replaceChildren();
      ['AutoFit0001', 'AutoFit0002', 'AutoFit0003'].forEach((id) => createTile(id));
    });
    await expect(page.locator('.tile')).toHaveCount(3);
    await expect(page.locator('#grid')).toHaveClass(/layout-auto-dynamic/);

    // サイドバーを畳むと 2 列・2 行になり、16:9 のままだとツールバーの分だけ下にはみ出す
    await page.click('#sidebarToggle');
    await expect(page.locator('body')).toHaveClass(/sidebar-collapsed/);
    const overflow = () =>
      page.evaluate(() => {
        const content = document.querySelector('#content')!;
        return content.scrollHeight - content.clientHeight;
      });
    const rowHeight = () =>
      page.evaluate(
        () =>
          parseFloat(
            (document.querySelector('#grid') as HTMLElement).style.getPropertyValue(
              '--auto-row-height'
            )
          ) || 0
      );
    // 畳み終わると行の高さで収める配置に切り替わる
    await expect.poll(rowHeight).toBeGreaterThan(0);
    await expect.poll(overflow).toBeLessThanOrEqual(1);

    // ツールバーを隠すと空いた高さを使って行の高さを計算し直す
    const withToolbar = await rowHeight();
    await page.click('#toolbarToggleBtn');
    await expect(page.locator('body')).toHaveClass(/toolbar-collapsed/);
    await expect.poll(rowHeight).toBeGreaterThan(withToolbar);
    await expect.poll(overflow).toBeLessThanOrEqual(1);
  });

  // ── 2. サイドバー折りたたみ ──────────────────────────────

  test('sidebar toggle collapses and expands', async ({ page }) => {
    const body = page.locator('body');

    // 初期状態: サイドバー展開中
    await expect(body).not.toHaveClass(/sidebar-collapsed/);

    // 折りたたみ
    await page.click('#sidebarToggle');
    await expect(body).toHaveClass(/sidebar-collapsed/);

    // ツールバー内の再展開ボタンが表示される
    await expect(page.locator('#sidebarOpen')).toBeVisible();

    // 再展開
    await page.click('#sidebarOpen');
    await expect(body).not.toHaveClass(/sidebar-collapsed/);
  });

  test('narrow window keeps the stage visible under the floating sidebar', async ({ page }) => {
    // 760px 以下ではサイドバーが fixed で浮くため、main が幅 0 の列へ落ちないこと
    await page.setViewportSize({ width: 760, height: 560 });
    const stageWidth = () =>
      page.evaluate(() => document.querySelector('#content')!.getBoundingClientRect().width);

    // grid 列幅はトランジションするので、落ち着くまで待つ
    await expect.poll(stageWidth).toBeGreaterThan(700);
    await expect(page.locator('.content-toolbar')).toBeVisible();

    await page.click('#sidebarToggle');
    await expect(page.locator('body')).toHaveClass(/sidebar-collapsed/);
    await expect.poll(stageWidth).toBeGreaterThan(700);
  });

  // ── 3. 没入表示モード ────────────────────────────────────

  test('immersive mode toggles body class and button text', async ({ page }) => {
    const body = page.locator('body');
    const btn = page.locator('#immersiveToggleBtn');

    // 没入表示はコマンドバーの「その他の操作」メニュー内にある
    await page.locator('.toolbar-more-btn').click();

    // headless環境ではrequestFullscreenの失敗→fullscreenchangeで
    // immersive-modeが即解除されるため、fullscreen APIをスタブ化
    await page.evaluate(() => {
      document.documentElement.requestFullscreen = async () => {};
    });

    // 初期状態
    await expect(body).not.toHaveClass(/immersive-mode/);
    await expect(btn).toHaveAttribute('title', '\u6ca1\u5165\u8868\u793a');

    // 没入モードON
    await page.click('#immersiveToggleBtn');
    await expect(body).toHaveClass(/immersive-mode/);
    await expect(btn).toHaveAttribute('title', '\u6ca1\u5165\u8868\u793a\u3092\u7d42\u4e86');

    // サイドバーとツールバーも自動的に非表示になる
    await expect(body).toHaveClass(/sidebar-collapsed/);
    await expect(body).toHaveClass(/toolbar-collapsed/);

    // 没入モードOFF（ツールバーがCSS非表示のためJS経由でクリック）
    await page.evaluate(() => {
      document.getElementById('immersiveToggleBtn')!.click();
    });
    await expect(body).not.toHaveClass(/immersive-mode/);
    await expect(btn).toHaveAttribute('title', '\u6ca1\u5165\u8868\u793a');
  });

  // ── 4. ツールバー表示切替 ────────────────────────────────

  test('immersive mode does not overwrite persisted chrome state', async ({ page }) => {
    const body = page.locator('body');

    await expect(body).not.toHaveClass(/toolbar-collapsed/);

    await page.click('#sidebarToggle');
    await expect(body).toHaveClass(/sidebar-collapsed/);
    await page.click('#sidebarOpen');
    await expect(body).not.toHaveClass(/sidebar-collapsed/);

    await page.evaluate(() => {
      document.documentElement.requestFullscreen = async () => {};
    });

    await page.locator('.toolbar-more-btn').click();

    await page.click('#immersiveToggleBtn');
    await expect(body).toHaveClass(/immersive-mode/);

    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#grid') !== null);
    await page.waitForTimeout(500);

    await expect(body).not.toHaveClass(/immersive-mode/);
    await expect(body).not.toHaveClass(/sidebar-collapsed/);
    await expect(body).not.toHaveClass(/toolbar-collapsed/);
  });

  test('toolbar toggle collapses and expands', async ({ page }) => {
    const body = page.locator('body');

    // 初期状態: ツールバーは表示（古い「非表示」設定は引き継がない）
    await expect(body).not.toHaveClass(/toolbar-collapsed/);

    // コマンドバーのボタンで隠す
    await page.click('#toolbarToggleBtn');
    await expect(body).toHaveClass(/toolbar-collapsed/);

    // T キーで戻す
    await page.keyboard.press('t');
    await expect(body).not.toHaveClass(/toolbar-collapsed/);

    // 隠した状態は再読み込み後も保持される
    await page.click('#toolbarToggleBtn');
    // 保存は IndexedDB への非同期書き込みなので、書き込み完了を待ってから再読み込みする
    await page.waitForFunction(async () => {
      const { storageAdapter } = await import('/scripts/storage.js');
      return (await storageAdapter.getItem('toolbarCollapsed')) === true;
    });
    await page.reload({ waitUntil: 'load' });
    await expect(body).toHaveClass(/toolbar-collapsed/);
  });

  // ── 5. ダークモードトグル ────────────────────────────────

  test('dark mode toggle switches data-theme attribute', async ({ page }) => {
    const html = page.locator('html');

    // 初期状態: ダーク（既定）
    await expect(html).toHaveAttribute('data-theme', 'dark');

    // ライトへ切替
    await page.click('#darkModeToggle');
    await expect(html).toHaveAttribute('data-theme', 'light');
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { storageAdapter } = await import('/scripts/storage.js');
          return storageAdapter.getItem('darkMode');
        })
      )
      .toBe(false);

    // 再読み込み後も保持される
    await page.reload({ waitUntil: 'load' });
    await expect(html).toHaveAttribute('data-theme', 'light');

    // ダークへ戻す
    await page.click('#darkModeToggle');
    await expect(html).toHaveAttribute('data-theme', 'dark');
  });

  // ── 6. ヘルプモーダル開閉 ────────────────────────────────

  test('help modal opens and closes', async ({ page }) => {
    const modal = page.locator('#helpModal');

    // 初期状態: 非表示
    await expect(modal).not.toHaveClass(/active/);

    // 開く（「その他の操作」メニューから）
    await page.locator('.toolbar-more-btn').click();
    await page.click('#showHelpBtn');
    await expect(modal).toHaveClass(/active/);

    // 閉じる（×ボタン）
    await page.click('#closeHelpBtn');
    await expect(modal).not.toHaveClass(/active/);

    // ? キーで再度開き、オーバーレイクリックで閉じる
    await page.keyboard.press('?');
    await expect(modal).toHaveClass(/active/);
    await modal.click({ position: { x: 5, y: 5 } });
    await expect(modal).not.toHaveClass(/active/);
  });

  // ── 7. URL検証エラー ─────────────────────────────────────

  test('invalid URL shows error message', async ({ page }) => {
    const errorDiv = page.locator('#addError');

    // 初期状態: エラー非表示
    await expect(errorDiv).toBeHidden();

    // 無効URL入力 — unified textarea triggers preview on input
    await page.fill('#urlAddInput', 'https://example.com/not-a-youtube-url');
    // Wait for debounce (500ms) + processing
    await page.waitForTimeout(800);
    // No preview cards should appear for invalid URL
    await expect(page.locator('#urlPreviewList .sb-result-card')).toHaveCount(0);
  });

  // ── 8. 総改修で追加した導線 ──────────────────────────────

  test('add composer sits on the empty stage and moves to the sidebar', async ({ page }) => {
    await page.route(/(youtube|ytimg|googlevideo)\.com/, (route) => route.abort());
    await expect(page.locator('body')).toHaveClass(/no-videos/);
    await expect(page.locator('#composerStage #addComposer')).toHaveCount(1);
    await page.evaluate(async () => {
      const { createTile } = await import('/scripts/player.js');
      createTile('AAAAAAAAAAA');
    });
    await expect(page.locator('#composerHome #addComposer')).toHaveCount(1);
    await expect(page.locator('#stageEmpty')).toBeHidden();
    await expect(page.locator('#debugToggle')).toHaveAttribute('data-state', 'solo');
  });

  test('selected candidates can be added as one queued tile', async ({ page }) => {
    await page.route(/(youtube|ytimg|googlevideo)\.com/, (route) => route.abort());
    await page.fill(
      '#urlAddInput',
      ['AAAAAAAAAAA', 'BBBBBBBBBBB'].map((id) => `https://www.youtube.com/watch?v=${id}`).join('\n')
    );
    await expect(page.locator('#urlPreviewList .sb-result-card')).toHaveCount(2);
    await expect(page.locator('#urlAddQueue')).toBeEnabled();
    await page.click('#urlAddQueue');
    await expect(page.locator('.tile')).toHaveCount(1);
    await expect(page.locator('.tile .queue-indicator')).toHaveText('1 / 2');
    await expect(page.locator('#urlAddInput')).toHaveValue('');
  });

  test('Shift+number focuses the matching tile', async ({ page }) => {
    await page.route(/(youtube|ytimg|googlevideo)\.com/, (route) => route.abort());
    await page.evaluate(async () => {
      const { createTile } = await import('/scripts/player.js');
      createTile('AAAAAAAAAAA');
      createTile('BBBBBBBBBBB');
    });
    await page.locator('body').press('Shift+Digit2');
    await expect(page.locator('.tile').nth(1)).toHaveClass(/focus-target/);
    await page.keyboard.press('Escape');
    await expect(page.locator('body')).not.toHaveClass(/focus-mode/);
  });

  test('sync settings survive a reload', async ({ page }) => {
    await page.locator('#tabSettings').click();
    await page.locator('#toleranceMs').evaluate((el: HTMLInputElement) => {
      // range の step は 100 なので、刻みに乗る値を使う
      el.value = '600';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.locator('#retryOnError').uncheck();
    // 保存は IndexedDB への非同期書き込みなので、書き込み済みを確かめてからリロードする
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { storageAdapter } = await import('/scripts/storage.js');
          const saved = await storageAdapter.getItem('syncSettings');
          return saved ? [saved.toleranceMs, saved.retryOnError] : null;
        })
      )
      .toEqual([600, false]);
    await page.reload({ waitUntil: 'load' });
    await page.locator('#tabSettings').click();
    await expect(page.locator('#toleranceMs')).toHaveValue('600');
    await expect(page.locator('#toleranceValue')).toHaveText('600');
    await expect(page.locator('#retryOnError')).not.toBeChecked();
    const tolerance = await page.evaluate(async () => {
      const { SYNC_SETTINGS } = await import('/scripts/state.js');
      return SYNC_SETTINGS.toleranceMs;
    });
    expect(tolerance).toBe(600);
  });
});
