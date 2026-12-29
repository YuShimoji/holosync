/**
 * @file scripts/ui.js
 * @brief App chrome: sidebar and its tabs, command bar and menus, theme,
 *        immersive mode, edge reveal, keyboard shortcuts, help modal,
 *        settings forms, toasts and the empty stage.
 */
import { storageAdapter } from './storage.js';
import { videos, playerStates, state, SYNC_SETTINGS, EDGE_REVEAL_DISTANCE_PX } from './state.js';
import { reloadTileIframe, sanitizeEmbedSettings, persistEmbedSettings } from './player.js';
import { syncAll, restartSyncLoop } from './sync.js';
import { toggleQuickFit, toggleFocusMode, isFocusModeActive, exitFocusMode } from './fitmode.js';
import { setDebugPanelOpen, isDebugPanelOpen } from './debug.js';
import { setLabel } from './icons.js';
import { openDialog, closeDialog, isDialogOpen } from './dialog.js';

// ── DOM References ─────────────────────────────────────────

const sidebarToggle = document.getElementById('sidebarToggle');
const sidebarOpen = document.getElementById('sidebarOpen');
const edgeToolbarReveal = document.getElementById('edgeToolbarReveal');
const edgeSidebarReveal = document.getElementById('edgeSidebarReveal');
const darkModeToggle = document.getElementById('darkModeToggle');
const toolbarToggleBtn = document.getElementById('toolbarToggleBtn');
const immersiveToggleBtn = document.getElementById('immersiveToggleBtn');
const helpModal = document.getElementById('helpModal');
const showHelpBtn = document.getElementById('showHelpBtn');
const closeHelpBtn = document.getElementById('closeHelpBtn');
const gridEl = document.getElementById('grid');

const UI_LABELS = {
  toolbarShow: 'ツールバーを表示',
  toolbarHide: 'ツールバーを隠す',
  sidebarOpen: 'サイドバーを開く',
  sidebarClose: 'サイドバーを閉じる',
  immersiveEnter: '没入表示',
  immersiveExit: '没入表示を終了',
};

// The toolbar carries the playback controls since layout version 2, so a
// "hidden" preference stored by an older layout is not carried over.
const UI_LAYOUT_VERSION = 2;

// Embed settings toggles
const embedControlsToggle = document.getElementById('embedControls');
const embedModestBrandingToggle = document.getElementById('embedModestBranding');
const embedRelatedVideosToggle = document.getElementById('embedRelatedVideos');
const embedPlaysInlineToggle = document.getElementById('embedPlaysInline');
const embedNoCookieToggle = document.getElementById('embedNoCookie');

// Sync settings
const leaderModeSelect = document.getElementById('leaderMode');
const manualLeaderSection = document.getElementById('manualLeaderSection');
const leaderIdSelect = document.getElementById('leaderId');
const toleranceMsInput = document.getElementById('toleranceMs');
const toleranceValue = document.getElementById('toleranceValue');
const syncFrequencyInput = document.getElementById('syncFrequency');
const syncFrequencyValue = document.getElementById('syncFrequencyValue');

// Recovery settings
const retryOnErrorCheckbox = document.getElementById('retryOnError');
const fallbackModeSelect = document.getElementById('fallbackMode');

// Empty stage / composer placement
const stageEmptyEl = document.getElementById('stageEmpty');
const composerEl = document.getElementById('addComposer');
const composerHome = document.getElementById('composerHome');
const composerStage = document.getElementById('composerStage');
const urlAddInput = document.getElementById('urlAddInput');

// ── Fullscreen ─────────────────────────────────────────────

async function exitFullscreenSafe() {
  if (!document.fullscreenElement || !document.exitFullscreen) {
    return;
  }
  try {
    await document.exitFullscreen();
  } catch (_) {
    // ignore
  }
}

// ── Edge Reveal ────────────────────────────────────────────

function clearEdgeRevealProximity() {
  document.body.classList.remove('edge-near-top', 'edge-near-left');
}

function syncEdgeRevealState() {
  const toolbarHidden = document.body.classList.contains('toolbar-collapsed');
  const sidebarHidden = document.body.classList.contains('sidebar-collapsed');

  if (edgeToolbarReveal) {
    edgeToolbarReveal.hidden = !toolbarHidden;
  }
  if (edgeSidebarReveal) {
    edgeSidebarReveal.hidden = !sidebarHidden;
  }

  if (!toolbarHidden || document.body.classList.contains('immersive-mode')) {
    document.body.classList.remove('edge-near-top');
  }
  if (!sidebarHidden || document.body.classList.contains('immersive-mode')) {
    document.body.classList.remove('edge-near-left');
  }
}

function notifyUiChromeLayoutChange(source) {
  window.dispatchEvent(
    new CustomEvent('holosync:ui-chrome-changed', {
      detail: { source },
    })
  );
}

// ── Sidebar / Toolbar / Immersive ──────────────────────────

/**
 * Update a control's visible label (when it has one) and its tooltip.
 * Icon-only buttons keep their SVG and only receive the tooltip.
 */
function setButtonLabel(button, text, title = text) {
  if (!button) {
    return;
  }
  const labelEl = button.querySelector('.menu-item-label');
  if (labelEl) {
    labelEl.textContent = text;
  } else if (!button.querySelector('svg')) {
    button.textContent = text;
  }
  setLabel(button, title);
}

function updateToolbarButtonState(collapsed) {
  setButtonLabel(toolbarToggleBtn, collapsed ? UI_LABELS.toolbarShow : UI_LABELS.toolbarHide);
  setButtonLabel(edgeToolbarReveal, UI_LABELS.toolbarShow);
}

function updateSidebarButtonState(collapsed) {
  setLabel(sidebarToggle, UI_LABELS.sidebarClose);
  if (sidebarOpen) {
    sidebarOpen.hidden = !collapsed;
    setLabel(sidebarOpen, UI_LABELS.sidebarOpen);
  }
  setButtonLabel(edgeSidebarReveal, UI_LABELS.sidebarOpen);
}

function updateImmersiveButtonState(enabled) {
  const label = enabled ? UI_LABELS.immersiveExit : UI_LABELS.immersiveEnter;
  if (immersiveToggleBtn) {
    immersiveToggleBtn.classList.toggle('success', enabled);
    setButtonLabel(immersiveToggleBtn, label);
  }
}

function setToolbarCollapsed(collapsed, options = {}) {
  const { persist = true, source = 'toolbar' } = options;
  const previous = document.body.classList.contains('toolbar-collapsed');
  document.body.classList.toggle('toolbar-collapsed', collapsed);
  updateToolbarButtonState(collapsed);
  syncEdgeRevealState();
  if (persist) {
    storageAdapter.setItem('toolbarCollapsed', collapsed);
  }
  if (previous !== collapsed) {
    notifyUiChromeLayoutChange(source);
  }
}

function setSidebarCollapsed(collapsed, options = {}) {
  const { persist = true, source = 'sidebar' } = options;
  const previous = document.body.classList.contains('sidebar-collapsed');
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  updateSidebarButtonState(collapsed);
  syncEdgeRevealState();
  if (persist) {
    storageAdapter.setItem('sidebarCollapsed', collapsed);
  }
  if (previous !== collapsed) {
    notifyUiChromeLayoutChange(source);
  }
}

async function setImmersiveMode(enabled) {
  state.immersiveModeEnabled = enabled;
  document.body.classList.toggle('immersive-mode', enabled);
  updateImmersiveButtonState(enabled);
  notifyUiChromeLayoutChange('immersive');
  if (enabled) {
    state.sidebarStateBeforeImmersive = document.body.classList.contains('sidebar-collapsed');
    state.toolbarStateBeforeImmersive = document.body.classList.contains('toolbar-collapsed');
    setSidebarCollapsed(true, { persist: false, source: 'immersive' });
    setToolbarCollapsed(true, { persist: false, source: 'immersive' });
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      try {
        await document.documentElement.requestFullscreen();
      } catch (_) {
        // ignore
      }
    }
    return;
  }
  restoreChromeAfterImmersive();
  if (document.fullscreenElement) {
    await exitFullscreenSafe();
  }
}

function restoreChromeAfterImmersive() {
  if (typeof state.sidebarStateBeforeImmersive === 'boolean') {
    setSidebarCollapsed(state.sidebarStateBeforeImmersive, {
      persist: false,
      source: 'immersive',
    });
  }
  if (typeof state.toolbarStateBeforeImmersive === 'boolean') {
    setToolbarCollapsed(state.toolbarStateBeforeImmersive, {
      persist: false,
      source: 'immersive',
    });
  }
  state.sidebarStateBeforeImmersive = null;
  state.toolbarStateBeforeImmersive = null;
}

// ── Theme ──────────────────────────────────────────────────

function applyTheme(theme, { persist = false } = {}) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try {
    // Mirror for the inline script in index.html (avoids a flash on load).
    localStorage.setItem('holosync:theme', next);
  } catch (_) {
    // ignore
  }
  setLabel(darkModeToggle, next === 'dark' ? 'ライトテーマに切り替え' : 'ダークテーマに切り替え');
  if (persist) {
    storageAdapter.setItem('darkMode', next === 'dark');
  }
}

// ── Sidebar tabs ───────────────────────────────────────────

const SIDEBAR_TABS = ['library', 'channel', 'settings'];

function selectSidebarTab(name, options = {}) {
  const { persist = true, focus = false } = options;
  const target = SIDEBAR_TABS.includes(name) ? name : SIDEBAR_TABS[0];
  for (const tab of document.querySelectorAll('.sb-tab')) {
    const selected = tab.dataset.tab === target;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    if (panel) {
      panel.hidden = !selected;
    }
    if (selected && focus) {
      tab.focus();
    }
  }
  if (target === 'settings' && SYNC_SETTINGS.leaderMode === 'manual') {
    updateLeaderIdOptions();
  }
  if (persist) {
    storageAdapter.setItem('sidebarTab', target);
  }
}

export function initSidebarTabs() {
  const tabs = [...document.querySelectorAll('.sb-tab')];
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => selectSidebarTab(tab.dataset.tab));
    tab.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      let nextIndex = null;
      if (step) {
        nextIndex = (index + step + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIndex = 0;
      } else if (e.key === 'End') {
        nextIndex = tabs.length - 1;
      }
      if (nextIndex !== null) {
        e.preventDefault();
        selectSidebarTab(tabs[nextIndex].dataset.tab, { focus: true });
      }
    });
  });

  // Any control can jump to a tab with data-open-tab="settings".
  document.addEventListener('click', (e) => {
    const opener = e.target.closest?.('[data-open-tab]');
    if (!opener) {
      return;
    }
    setSidebarCollapsed(false);
    selectSidebarTab(opener.dataset.openTab);
  });

  void (async () => {
    selectSidebarTab(await storageAdapter.getItem('sidebarTab'), { persist: false });
  })();
}

// ── Menus (details popovers in the command bar) ────────────

function closeMenus(except = null) {
  for (const menu of document.querySelectorAll('details.cmd-menu[open]')) {
    if (menu !== except) {
      menu.open = false;
    }
  }
}

function initMenus() {
  for (const menu of document.querySelectorAll('details.cmd-menu')) {
    menu.addEventListener('toggle', () => {
      if (menu.open) {
        closeMenus(menu);
      }
    });
    // Choosing an action closes the menu; adjusting a field keeps it open.
    menu.addEventListener('click', (e) => {
      if (e.target.closest('.menu-item')) {
        menu.open = false;
      }
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest?.('details.cmd-menu')) {
      closeMenus();
    }
  });
  // Clicking into a video iframe blurs the window without a pointer event here.
  window.addEventListener('blur', () => closeMenus());
}

// ── Help Modal ─────────────────────────────────────────────

function showHelp() {
  openDialog(helpModal, closeHelpBtn);
}

// ── Embed Settings UI ──────────────────────────────────────

function syncEmbedSettingsUI() {
  if (embedControlsToggle) {
    embedControlsToggle.checked = state.embedSettings.controls === 1;
  }
  if (embedModestBrandingToggle) {
    embedModestBrandingToggle.checked = state.embedSettings.modestbranding === 1;
  }
  if (embedRelatedVideosToggle) {
    embedRelatedVideosToggle.checked = state.embedSettings.rel === 1;
  }
  if (embedPlaysInlineToggle) {
    embedPlaysInlineToggle.checked = state.embedSettings.playsinline === 1;
  }
  if (embedNoCookieToggle) {
    embedNoCookieToggle.checked = state.embedSettings.noCookie === 1;
  }
}

function applyEmbedSettingsToExistingVideos() {
  // Tiles that have not loaded yet pick the new settings up when they do.
  videos.filter((video) => video.iframeLoaded).forEach(reloadTileIframe);
  if (videos.length > 0) {
    setTimeout(() => {
      syncAll();
    }, 1200);
  }
}

function handleEmbedSettingsChange() {
  state.embedSettings = sanitizeEmbedSettings({
    controls: embedControlsToggle?.checked,
    modestbranding: embedModestBrandingToggle?.checked,
    rel: embedRelatedVideosToggle?.checked,
    playsinline: embedPlaysInlineToggle?.checked,
    noCookie: embedNoCookieToggle?.checked,
  });
  persistEmbedSettings();
  applyEmbedSettingsToExistingVideos();
}

// ── Sync Settings / Leader Options ─────────────────────────

function updateLeaderIdOptions() {
  leaderIdSelect.replaceChildren();
  const auto = document.createElement('option');
  auto.value = '';
  auto.textContent = '自動で選ぶ';
  leaderIdSelect.appendChild(auto);
  videos.forEach((v, index) => {
    const option = document.createElement('option');
    option.value = v.tileId;
    option.textContent = `${index + 1}. ${v.meta?.title || v.id}`;
    leaderIdSelect.appendChild(option);
  });
  const selected =
    videos.find((v) => v.tileId === SYNC_SETTINGS.leaderId) ||
    videos.find((v) => v.id === SYNC_SETTINGS.leaderId);
  leaderIdSelect.value = selected?.tileId || '';
}

function applyTolerance(ms) {
  SYNC_SETTINGS.toleranceMs = ms;
  // Keep soft/hard thresholds proportional to tolerance
  SYNC_SETTINGS.softToleranceMs = Math.round(ms * 0.5);
  SYNC_SETTINGS.hardToleranceMs = Math.round(ms * 3.33);
  toleranceMsInput.value = String(ms);
  toleranceValue.textContent = String(ms);
}

function applySyncFrequency(hz) {
  SYNC_SETTINGS.probeIntervalMs = Math.round(1000 / hz);
  syncFrequencyInput.value = String(hz);
  syncFrequencyValue.textContent = String(hz);
}

function applyLeaderMode(mode) {
  SYNC_SETTINGS.leaderMode = mode;
  leaderModeSelect.value = mode;
  manualLeaderSection.hidden = mode !== 'manual';
  if (mode === 'manual') {
    updateLeaderIdOptions();
  }
}

function persistSyncSettings() {
  storageAdapter.setItem('syncSettings', {
    leaderMode: SYNC_SETTINGS.leaderMode,
    leaderId: SYNC_SETTINGS.leaderId,
    toleranceMs: SYNC_SETTINGS.toleranceMs,
    frequencyHz: Number(syncFrequencyInput.value),
    retryOnError: SYNC_SETTINGS.retryOnError,
    fallbackMode: SYNC_SETTINGS.fallbackMode,
  });
}

function optionValues(select) {
  return [...select.options].map((option) => option.value);
}

async function restoreSyncSettings() {
  const saved = await storageAdapter.getItem('syncSettings');
  if (!saved || typeof saved !== 'object') {
    return;
  }
  const tolerance = Number(saved.toleranceMs);
  if (tolerance >= Number(toleranceMsInput.min) && tolerance <= Number(toleranceMsInput.max)) {
    applyTolerance(tolerance);
  }
  const hz = Number(saved.frequencyHz);
  if (hz >= Number(syncFrequencyInput.min) && hz <= Number(syncFrequencyInput.max)) {
    applySyncFrequency(hz);
    restartSyncLoop();
  }
  if (typeof saved.retryOnError === 'boolean') {
    SYNC_SETTINGS.retryOnError = saved.retryOnError;
    retryOnErrorCheckbox.checked = saved.retryOnError;
  }
  if (optionValues(fallbackModeSelect).includes(saved.fallbackMode)) {
    SYNC_SETTINGS.fallbackMode = saved.fallbackMode;
    fallbackModeSelect.value = saved.fallbackMode;
  }
  if (typeof saved.leaderId === 'string' && saved.leaderId) {
    SYNC_SETTINGS.leaderId = saved.leaderId;
  }
  if (optionValues(leaderModeSelect).includes(saved.leaderMode)) {
    applyLeaderMode(saved.leaderMode);
  }
}

// ── Empty stage and composer placement ─────────────────────
// With no videos the add composer sits in the middle of the stage; once a
// video exists it moves to the top of the sidebar. It is one element, so the
// input, candidates and selection keep their state across the move.

let _stageReady = false;

export function refreshStageEmpty() {
  if (!_stageReady) {
    return;
  }
  const empty = videos.length === 0;
  document.body.classList.toggle('no-videos', empty);
  stageEmptyEl.hidden = !empty;
  const slot = empty ? composerStage : composerHome;
  if (composerEl.parentElement !== slot) {
    const focused = composerEl.contains(document.activeElement) ? document.activeElement : null;
    slot.appendChild(composerEl);
    focused?.focus();
  }
  if (SYNC_SETTINGS.leaderMode === 'manual') {
    updateLeaderIdOptions();
  }
}

/** Call once the stored session has been restored. */
export function markStageReady() {
  _stageReady = true;
  document.body.classList.remove('app-booting');
  refreshStageEmpty();
}

/** Put the caret in the add composer, opening the sidebar when it lives there. */
export function focusComposer() {
  if (composerEl.parentElement === composerHome) {
    setSidebarCollapsed(false);
  }
  requestAnimationFrame(() => urlAddInput.focus());
}

// ── Init ───────────────────────────────────────────────────

/**
 * Set up all UI event listeners.
 * @param {object} deps - External dependencies
 * @param {Function} deps.playAll
 * @param {Function} deps.pauseAll
 * @param {Function} deps.muteAll
 * @param {Function} deps.unmuteAll
 * @param {Function} deps.syncNow
 */
export function initUI(deps) {
  initMenus();

  // Sidebar
  sidebarToggle.addEventListener('click', () => {
    setSidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'));
  });
  sidebarOpen.addEventListener('click', () => {
    setSidebarCollapsed(false);
  });
  if (edgeToolbarReveal) {
    edgeToolbarReveal.addEventListener('click', () => {
      // In focus mode, exit focus (which restores chrome) instead of toggling toolbar alone
      if (isFocusModeActive()) {
        exitFocusMode();
      } else {
        setToolbarCollapsed(false);
      }
      clearEdgeRevealProximity();
    });
  }
  if (edgeSidebarReveal) {
    edgeSidebarReveal.addEventListener('click', () => {
      if (isFocusModeActive()) {
        exitFocusMode();
      } else {
        setSidebarCollapsed(false);
      }
      clearEdgeRevealProximity();
    });
  }

  // Edge reveal proximity
  // Note: pointermove fires for both mouse and pen/touch and behaves more
  // consistently than mousemove during iframe transitions on Electron, where
  // long-running sessions occasionally see mousemove starve.
  const handleEdgeProximity = (event) => {
    if (document.body.classList.contains('immersive-mode')) {
      clearEdgeRevealProximity();
      return;
    }
    const toolbarHidden = document.body.classList.contains('toolbar-collapsed');
    const sidebarHidden = document.body.classList.contains('sidebar-collapsed');
    const nearTop = toolbarHidden && event.clientY <= EDGE_REVEAL_DISTANCE_PX;
    const nearLeft = sidebarHidden && event.clientX <= EDGE_REVEAL_DISTANCE_PX;
    document.body.classList.toggle('edge-near-top', nearTop);
    document.body.classList.toggle('edge-near-left', nearLeft);
  };
  document.addEventListener('mousemove', handleEdgeProximity, { passive: true });
  document.addEventListener('pointermove', handleEdgeProximity, { passive: true });
  // mouseout fires when the pointer crosses into a child element (including
  // iframes). When the relatedTarget is an iframe we still want to clear the
  // edge classes — otherwise the reveal can stick visible while the cursor
  // is parked over a YouTube tile and the next genuine edge approach won't
  // re-trigger the fade-in animation.
  document.addEventListener('mouseout', (event) => {
    const rt = event.relatedTarget;
    if (!rt || rt.tagName === 'IFRAME') {
      clearEdgeRevealProximity();
    }
  });
  window.addEventListener('blur', clearEdgeRevealProximity);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearEdgeRevealProximity();
    }
  });

  // Toolbar toggle
  if (toolbarToggleBtn) {
    toolbarToggleBtn.addEventListener('click', () => {
      setToolbarCollapsed(!document.body.classList.contains('toolbar-collapsed'));
    });
  }

  // Immersive mode
  if (immersiveToggleBtn) {
    immersiveToggleBtn.addEventListener('click', async () => {
      await setImmersiveMode(!state.immersiveModeEnabled);
    });
  }

  // Fullscreen change
  document.addEventListener('fullscreenchange', () => {
    const isFullscreen = Boolean(document.fullscreenElement);
    document.body.classList.toggle('is-fullscreen', isFullscreen);
    if (!isFullscreen && state.immersiveModeEnabled) {
      state.immersiveModeEnabled = false;
      document.body.classList.remove('immersive-mode');
      restoreChromeAfterImmersive();
      updateImmersiveButtonState(false);
    }
  });

  // Theme
  if (darkModeToggle) {
    darkModeToggle.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'light' ? 'dark' : 'light', { persist: true });
    });
  }

  // Restore theme and sidebar/toolbar state
  void (async () => {
    const [darkMode, collapsed, toolbarCollapsed, layoutVersion] = await Promise.all([
      storageAdapter.getItem('darkMode'),
      storageAdapter.getItem('sidebarCollapsed'),
      storageAdapter.getItem('toolbarCollapsed'),
      storageAdapter.getItem('uiLayoutVersion'),
    ]);
    // Dark is the default look; only an explicit "off" selects the light theme.
    applyTheme(darkMode === false ? 'light' : 'dark');
    setSidebarCollapsed(collapsed === true, { persist: false, source: 'restore' });
    const toolbarHidden = layoutVersion === UI_LAYOUT_VERSION && toolbarCollapsed === true;
    setToolbarCollapsed(toolbarHidden, { persist: false, source: 'restore' });
    if (layoutVersion !== UI_LAYOUT_VERSION) {
      storageAdapter.setItem('uiLayoutVersion', UI_LAYOUT_VERSION);
      storageAdapter.setItem('toolbarCollapsed', false);
    }
  })();

  // Help modal
  showHelpBtn.addEventListener('click', showHelp);
  document.getElementById('emptyHelpBtn')?.addEventListener('click', showHelp);
  closeHelpBtn.addEventListener('click', closeDialog);
  helpModal.addEventListener('click', (e) => {
    if (e.target === helpModal) {
      closeDialog();
    }
  });

  // Add composer entry points
  document.getElementById('addVideoBtn')?.addEventListener('click', focusComposer);
  document.getElementById('emptyFeedBtn')?.addEventListener('click', () => {
    document.getElementById('feedOpen')?.click();
  });

  // Empty stage follows the tile list.
  new MutationObserver(refreshStageEmpty).observe(gridEl, { childList: true });

  // Embed settings
  [
    embedControlsToggle,
    embedModestBrandingToggle,
    embedRelatedVideosToggle,
    embedPlaysInlineToggle,
    embedNoCookieToggle,
  ]
    .filter(Boolean)
    .forEach((input) => {
      input.addEventListener('change', handleEmbedSettingsChange);
    });

  // SP-021/F-01: quick-fit auto-aspect option (Electron only)
  const quickFitAutoAspect = document.getElementById('quickFitAutoAspect');
  if (quickFitAutoAspect) {
    if (!window.electronWindow?.setContentAspect) {
      document.getElementById('quickFitSettings').hidden = true;
    }
    void (async () => {
      const stored = await storageAdapter.getItem('quickFitAutoAspect');
      quickFitAutoAspect.checked = stored === true;
    })();
    quickFitAutoAspect.addEventListener('change', (e) => {
      storageAdapter.setItem('quickFitAutoAspect', e.target.checked);
    });
  }
  // URL transfer needs the desktop app's protocol handler.
  if (!window.electronTransfer) {
    document.getElementById('transferSettings').hidden = true;
  }

  // Recovery settings
  retryOnErrorCheckbox.addEventListener('change', (e) => {
    SYNC_SETTINGS.retryOnError = e.target.checked;
    persistSyncSettings();
  });
  fallbackModeSelect.addEventListener('change', (e) => {
    SYNC_SETTINGS.fallbackMode = e.target.value;
    persistSyncSettings();
  });

  // Sync settings
  leaderModeSelect.addEventListener('change', (e) => {
    applyLeaderMode(e.target.value);
    persistSyncSettings();
  });
  leaderIdSelect.addEventListener('change', (e) => {
    SYNC_SETTINGS.leaderId = e.target.value || null;
    persistSyncSettings();
  });
  toleranceMsInput.addEventListener('input', (e) => {
    applyTolerance(parseInt(e.target.value, 10));
  });
  toleranceMsInput.addEventListener('change', persistSyncSettings);
  syncFrequencyInput.addEventListener('input', (e) => {
    applySyncFrequency(parseInt(e.target.value, 10));
    restartSyncLoop();
  });
  syncFrequencyInput.addEventListener('change', persistSyncSettings);
  void restoreSyncSettings();

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (isDialogOpen()) {
      return;
    }
    const tag = e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) {
      return;
    }
    if (e.key === 'Escape') {
      handleEscape(e);
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    // Shift+1..9: focus the Nth tile (e.code keeps this layout independent).
    const digit = /^Digit([1-9])$/.exec(e.code);
    if (e.shiftKey && digit) {
      const target = videos[Number(digit[1]) - 1];
      if (target) {
        e.preventDefault();
        toggleFocusMode(target.tileId);
      }
      return;
    }

    switch (e.key) {
      case ' ':
        // Space presses a control reached with the keyboard; after a mouse click it stays play/pause.
        if (e.target.matches?.('button:focus-visible, summary:focus-visible')) {
          return;
        }
        e.preventDefault();
        if (
          videos.some((v) => {
            const rec = playerStates.get(v.iframe?.contentWindow);
            return rec && rec.state === 1;
          })
        ) {
          deps.pauseAll();
        } else {
          deps.playAll();
        }
        break;
      case 'm':
      case 'M':
        deps.muteAll();
        break;
      case 'u':
      case 'U':
        deps.unmuteAll();
        break;
      case 'F11':
        e.preventDefault();
        setImmersiveMode(!state.immersiveModeEnabled);
        break;
      case 's':
      case 'S':
        deps.syncNow();
        break;
      case 't':
      case 'T':
        setToolbarCollapsed(!document.body.classList.contains('toolbar-collapsed'));
        break;
      case 'f':
      case 'F':
        // SP-021/F-01: quick-fit — フィット + 全 chrome 非表示 一括トグル
        e.preventDefault();
        toggleQuickFit();
        break;
      case '?':
        showHelp();
        break;
    }
  });
}

/** Escape closes the topmost transient surface. Focus and quick-fit are handled in fitmode.js. */
function handleEscape(e) {
  if (document.fullscreenElement) {
    e.preventDefault();
    exitFullscreenSafe();
    if (state.immersiveModeEnabled) {
      setImmersiveMode(false);
    }
    return;
  }
  if (document.querySelector('details.cmd-menu[open]')) {
    closeMenus();
  } else if (isDebugPanelOpen()) {
    setDebugPanelOpen(false);
  }
}

// ── Toast Notification ──────────────────────────────────────

let _toastContainer = null;

function ensureToastContainer() {
  if (_toastContainer) {
    return _toastContainer;
  }
  _toastContainer = document.createElement('div');
  _toastContainer.id = 'toastContainer';
  _toastContainer.className = 'toast-container';
  document.body.appendChild(_toastContainer);
  return _toastContainer;
}

/**
 * Show a brief toast notification.
 * @param {string} message
 * @param {number|object} [options] - Duration in ms, or an options object.
 * @param {number} [options.duration=3200]
 * @param {'info'|'error'|'live'} [options.kind='info']
 * @param {string} [options.key] - A new toast replaces an earlier one with the same key.
 * @param {string} [options.actionLabel] - Label of an optional action button.
 * @param {Function} [options.onAction]
 */
export function showToast(message, options = {}) {
  const opts = typeof options === 'number' ? { duration: options } : options;
  const { duration = 3200, kind = 'info', key, actionLabel, onAction } = opts;
  const container = ensureToastContainer();
  if (key) {
    container.querySelector(`[data-key="${key}"]`)?.remove();
  }
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.dataset.kind = kind;
  if (key) {
    toast.dataset.key = key;
  }
  toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const text = document.createElement('span');
  text.textContent = message;
  toast.appendChild(text);

  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    toast.classList.remove('show');
    toast.addEventListener('transitionend', () => toast.remove(), { once: true });
    // Fallback removal
    setTimeout(() => toast.remove(), 500);
  };

  if (actionLabel && typeof onAction === 'function') {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'toast-action';
    action.textContent = actionLabel;
    action.addEventListener('click', () => {
      onAction();
      dismiss();
    });
    toast.appendChild(action);
  }

  container.appendChild(toast);
  // Trigger enter animation
  requestAnimationFrame(() => toast.classList.add('show'));
  timer = setTimeout(dismiss, duration);
}

export { syncEmbedSettingsUI, setSidebarCollapsed, setToolbarCollapsed, selectSidebarTab };
