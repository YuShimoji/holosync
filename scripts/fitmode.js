/**
 * @file scripts/fitmode.js
 * @brief Fit mode controller: dynamic auto-column layout, cover/contain toggle,
 *        focus mode (single video maximized), and quick-fit — all independent of
 *        the regular layout select.
 */
import { storageAdapter } from './storage.js';
import { videos } from './state.js';
import { setIcon, setLabel } from './icons.js';

const gridEl = document.getElementById('grid');
const fitModeBtn = document.getElementById('fitModeBtn');
const fitModeIcon = document.getElementById('fitModeIcon');
const layoutSelect = document.getElementById('layoutSelect');

// ── State ──────────────────────────────────────────────────
const fitState = {
  coverMode: false, // true = fill (cover), false = standard (contain + aspect-ratio)
  focusTileId: null, // non-null = focus mode active for this video
  _savedFocusState: null, // sidebar/toolbar/frameless state before focus
  quickFitActive: false, // SP-021/F-01 quick-fit (all chrome hidden, grid preserved)
  _savedQuickFitState: null,
};

// ── Dynamic column calculation ─────────────────────────────
// Given video count & container size, find optimal column count
// that minimizes wasted space while fitting all tiles in view.
// containerW/H are the grid's content box; gaps are the grid's column/row gaps.
// Returns { cols, rowHeight } where rowHeight is null when 16:9 fits naturally.
function calcOptimalLayout(containerW, containerH, count, colGap = 0, rowGap = 0) {
  if (count <= 1) {
    const naturalH = containerW * (9 / 16);
    const rowHeight = naturalH > containerH ? Math.floor(containerH) : null;
    return { cols: 1, rowHeight };
  }

  let bestCols = 1;
  let bestScore = -Infinity;
  let bestRowH = null;

  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const cellW = (containerW - colGap * (cols - 1)) / cols;
    const rowsH = containerH - rowGap * (rows - 1); // height left for the rows themselves
    const naturalH = cellW * (9 / 16);
    const usedH = rows * naturalH;

    let rowH = null;
    let actualCellH = naturalH;

    if (usedH > rowsH) {
      // Tiles overflow — constrain row height to fit all rows
      rowH = Math.floor(rowsH / rows);
      actualCellH = rowH;
    }

    // Score: prefer layouts that fill the screen with minimal waste
    // and keep tiles close to 16:9 aspect ratio
    const fillRatio = (rows * actualCellH) / rowsH; // 1.0 = perfect fit
    const aspectDeviation = Math.abs(actualCellH / cellW - 9 / 16);
    const score = fillRatio - aspectDeviation * 2; // penalize aspect distortion

    if (score > bestScore) {
      bestScore = score;
      bestCols = cols;
      bestRowH = rowH;
    }
  }
  return { cols: bestCols, rowHeight: bestRowH };
}

// Apply dynamic columns (and row height) to the grid CSS variables
function applyDynamicColumns() {
  if (!gridEl.classList.contains('layout-auto-dynamic')) {
    return;
  }
  // Measure the space the tiles really get: the scroll box minus what sits above the
  // grid (the sticky command bar) and the grid's own padding and gaps.
  const contentEl = gridEl.parentElement;
  const cs = getComputedStyle(gridEl);
  const px = (v) => parseFloat(v) || 0;
  const above = contentEl && gridEl.offsetParent === contentEl ? gridEl.offsetTop : 0;
  const outerW = contentEl ? contentEl.clientWidth : gridEl.clientWidth;
  const outerH = contentEl ? contentEl.clientHeight - above : gridEl.clientHeight;
  const w = outerW - px(cs.paddingLeft) - px(cs.paddingRight);
  const h = outerH - px(cs.paddingTop) - px(cs.paddingBottom);
  const count = videos.length;
  const { cols, rowHeight } = calcOptimalLayout(w, h, count, px(cs.columnGap), px(cs.rowGap));
  gridEl.style.setProperty('--auto-cols', String(cols));
  if (rowHeight) {
    gridEl.style.setProperty('--auto-row-height', rowHeight + 'px');
    gridEl.classList.add('auto-fit-rows');
  } else {
    gridEl.style.removeProperty('--auto-row-height');
    gridEl.classList.remove('auto-fit-rows');
  }
}

/**
 * Turn the "auto" layout's dynamic column fitting on or off.
 * @param {boolean} enabled
 */
export function setAutoDynamicLayout(enabled) {
  gridEl.classList.toggle('layout-auto-dynamic', enabled);
  if (enabled) {
    applyDynamicColumns();
  } else {
    gridEl.classList.remove('auto-fit-rows');
    gridEl.style.removeProperty('--auto-cols');
    gridEl.style.removeProperty('--auto-row-height');
  }
}

// ── Cover Mode ─────────────────────────────────────────────
// Contain shows the whole 16:9 frame; Cover crops it to fill cells that are not
// 16:9 (constrained auto rows, focus mode). See .grid.fit-cover in stage.css.
function setCoverMode(enabled) {
  fitState.coverMode = enabled;
  gridEl.classList.toggle('fit-cover', enabled);
  storageAdapter.setItem('fitCoverMode', enabled);

  setIcon(fitModeIcon, enabled ? 'cover' : 'contain');
  if (fitModeBtn) {
    fitModeBtn.classList.toggle('active', enabled);
    fitModeBtn.setAttribute('aria-pressed', String(enabled));
    setLabel(
      fitModeBtn,
      enabled
        ? '表示: 余白なし（切り抜き）→ クリックで全体を表示'
        : '表示: 全体を表示 → クリックで余白なし（切り抜き）'
    );
  }
  applyDynamicColumns();
}

// ── Focus Mode (SP-021/F-02+F-11) ─────────────────────────────
// Single video maximized, all chrome hidden.
// Entry: tile double-click, tile focus button, or toggleFocusMode(tileId).
// Exit: ESC, or edge-hover reveal buttons (top/left) to temporarily show chrome.
let _uiDeps = null; // { setSidebarCollapsed, setToolbarCollapsed }

function setFocusMode(tileId) {
  if (fitState.focusTileId) {
    exitFocusMode();
  }

  // Save current chrome state
  fitState._savedFocusState = {
    sidebarCollapsed: document.body.classList.contains('sidebar-collapsed'),
    toolbarCollapsed: document.body.classList.contains('toolbar-collapsed'),
    frameless: document.body.classList.contains('frameless-mode'),
  };

  fitState.focusTileId = tileId;
  storageAdapter.setItem('focusTileId', tileId);
  document.body.classList.add('focus-mode');

  // Mark the focused tile
  const entry = videos.find((v) => v.tileId === tileId);
  if (entry?.tile) {
    entry.tile.classList.add('focus-target');
  }

  // Hide all chrome
  if (_uiDeps) {
    _uiDeps.setSidebarCollapsed(true, { persist: false, source: 'focus' });
    _uiDeps.setToolbarCollapsed(true, { persist: false, source: 'focus' });
  }
}

export function exitFocusMode() {
  if (!fitState.focusTileId) {
    return;
  }

  const prevId = fitState.focusTileId;
  fitState.focusTileId = null;
  storageAdapter.setItem('focusTileId', null);
  document.body.classList.remove('focus-mode');

  // Remove focus-target from tile
  const entry = videos.find((v) => v.tileId === prevId);
  if (entry?.tile) {
    entry.tile.classList.remove('focus-target');
  }

  // Restore chrome state
  const saved = fitState._savedFocusState;
  if (saved && _uiDeps) {
    _uiDeps.setSidebarCollapsed(saved.sidebarCollapsed, { persist: false, source: 'focus' });
    _uiDeps.setToolbarCollapsed(saved.toolbarCollapsed, { persist: false, source: 'focus' });
  }
  fitState._savedFocusState = null;
}

/** @returns {boolean} Whether focus mode is currently active */
export function isFocusModeActive() {
  return fitState.focusTileId !== null;
}

// ── Quick Fit (SP-021/F-01) ────────────────────────────────
// One-action toggle: hides sidebar/toolbar, enables frameless, preserves grid.
// Differs from focus mode (F-11) in that all tiles remain visible.
function enterQuickFit() {
  fitState._savedQuickFitState = {
    sidebarCollapsed: document.body.classList.contains('sidebar-collapsed'),
    toolbarCollapsed: document.body.classList.contains('toolbar-collapsed'),
    frameless: document.body.classList.contains('frameless-mode'),
  };
  fitState.quickFitActive = true;
  document.body.classList.add('quick-fit-mode');

  if (_uiDeps) {
    _uiDeps.setSidebarCollapsed(true, { persist: false, source: 'quickfit' });
    _uiDeps.setToolbarCollapsed(true, { persist: false, source: 'quickfit' });
  }
  if (!fitState._savedQuickFitState.frameless && window.electronWindow?.setFramelessMode) {
    void window.electronWindow.setFramelessMode(true);
  }

  // SP-021/F-01 optional: match window aspect to 16:9 when enabled in settings.
  void (async () => {
    const enabled = await storageAdapter.getItem('quickFitAutoAspect');
    if (enabled === true && window.electronWindow?.setContentAspect) {
      window.electronWindow.setContentAspect(16, 9);
    }
  })();
}

function exitQuickFit() {
  if (!fitState.quickFitActive) {
    return;
  }
  const saved = fitState._savedQuickFitState;
  fitState.quickFitActive = false;
  document.body.classList.remove('quick-fit-mode');
  if (saved && _uiDeps) {
    _uiDeps.setSidebarCollapsed(saved.sidebarCollapsed, { persist: false, source: 'quickfit' });
    _uiDeps.setToolbarCollapsed(saved.toolbarCollapsed, { persist: false, source: 'quickfit' });
    if (
      saved.frameless !== document.body.classList.contains('frameless-mode') &&
      window.electronWindow?.setFramelessMode
    ) {
      void window.electronWindow.setFramelessMode(saved.frameless);
    }
  }
  fitState._savedQuickFitState = null;
}

export function toggleQuickFit() {
  if (fitState.quickFitActive) {
    exitQuickFit();
  } else {
    enterQuickFit();
  }
}

// ── Fit Window to Videos (SP-021/F-10) ─────────────────────
// Electron only. Resizes window height to match current grid aspect,
// assuming every video is 16:9. Manual one-shot trigger (not a toggle).
export function fitWindowToVideos() {
  if (!window.electronWindow?.setContentAspect) {
    return;
  }
  const count = videos.length;
  if (count === 0) {
    return;
  }
  const cols = resolveCurrentCols(count);
  const rows = Math.ceil(count / cols);
  window.electronWindow.setContentAspect(cols * 16, rows * 9);
}

function resolveCurrentCols(count) {
  const classes = Array.from(gridEl.classList);
  if (classes.includes('layout-theater')) {
    return 1;
  }
  const fixed = classes.find((c) => /^layout-\d+$/.test(c));
  if (fixed) {
    return parseInt(fixed.slice('layout-'.length), 10) || 1;
  }
  const autoCols = parseInt(gridEl.style.getPropertyValue('--auto-cols'), 10);
  if (Number.isFinite(autoCols) && autoCols > 0) {
    return autoCols;
  }
  const contentEl = gridEl.parentElement;
  const w = contentEl ? contentEl.clientWidth : gridEl.clientWidth;
  const h = contentEl ? contentEl.clientHeight : gridEl.clientHeight;
  return calcOptimalLayout(w, h, count).cols;
}

// ── Public API ─────────────────────────────────────────────
function toggleCoverMode() {
  setCoverMode(!fitState.coverMode);
}

export function toggleFocusMode(tileId) {
  if (fitState.focusTileId === tileId) {
    exitFocusMode();
  } else {
    setFocusMode(tileId);
  }
}

export function onVideosChanged() {
  applyDynamicColumns();
}

// ── Init ────────────────────────────────────────────────────
export function initFitMode(deps) {
  // Store UI deps for focus mode chrome control
  if (deps) {
    _uiDeps = deps;
  }

  // Fit/Cover toggle button
  fitModeBtn?.addEventListener('click', toggleCoverMode);

  // ESC key exits focus mode or quick-fit
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') {
      return;
    }
    if (fitState.focusTileId) {
      e.preventDefault();
      e.stopPropagation();
      exitFocusMode();
    } else if (fitState.quickFitActive) {
      e.preventDefault();
      e.stopPropagation();
      exitQuickFit();
    }
  });

  // Quick-fit button (SP-021/F-01)
  const quickFitBtn = document.getElementById('quickFitBtn');
  quickFitBtn?.addEventListener('click', toggleQuickFit);

  // Fit-window button (SP-021/F-10) — resizes window to match video grid aspect.
  const fitWindowBtn = document.getElementById('fitWindowBtn');
  if (fitWindowBtn) {
    if (!window.electronWindow?.setContentAspect) {
      fitWindowBtn.hidden = true; // Electron 専用。Web 環境では非表示
    } else {
      fitWindowBtn.addEventListener('click', fitWindowToVideos);
    }
  }

  // ResizeObserver for dynamic auto layout
  const ro = new ResizeObserver(() => {
    applyDynamicColumns();
  });
  const contentEl = gridEl.parentElement;
  if (contentEl) {
    ro.observe(contentEl);
    // The command bar's height (wrap, collapse) changes the room left for tiles.
    const toolbarEl = contentEl.querySelector('.content-toolbar');
    if (toolbarEl) {
      ro.observe(toolbarEl);
    }
  }
  // Re-fit when tiles are added or removed from any entry point.
  new MutationObserver(() => applyDynamicColumns()).observe(gridEl, { childList: true });

  // Restore state
  (async () => {
    const cover = await storageAdapter.getItem('fitCoverMode');
    if (cover === true) {
      setCoverMode(true);
    }
    // Clean up legacy fullFit storage key (Full-Fit abolished in F-02)
    storageAdapter.setItem('fitFullFit', null);
  })();

  // The layout select drives dynamic mode through layout.js; this covers the
  // initial state before any stored layout is applied.
  setAutoDynamicLayout((layoutSelect?.value || 'auto') === 'auto');
}
