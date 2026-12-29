/**
 * @file scripts/dialog.js
 * @brief Modal dialog behaviour: initial focus, focus trap, Escape and focus return.
 */

const FOCUSABLE = 'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])';

let _active = null;

/** @returns {boolean} */
export function isDialogOpen() {
  return _active !== null;
}

/**
 * @param {HTMLElement} overlay - The .modal-overlay element.
 * @param {HTMLElement|null} [initialFocus]
 */
export function openDialog(overlay, initialFocus = null) {
  if (_active?.overlay !== overlay) {
    closeDialog();
    // A menu item that opened the dialog is hidden by now; return to its menu button.
    const opener = document.activeElement;
    const menu = opener?.closest?.('details.cmd-menu');
    _active = { overlay, returnTo: menu?.querySelector('summary') || opener };
  }
  overlay.classList.add('active');
  (initialFocus || overlay.querySelector(FOCUSABLE))?.focus();
}

/** Close the open dialog, if any, and give the focus back. */
export function closeDialog() {
  if (!_active) {
    return;
  }
  const { overlay, returnTo } = _active;
  _active = null;
  overlay.classList.remove('active');
  if (returnTo?.isConnected) {
    returnTo.focus({ focusVisible: false });
  }
}

// Runs before every document-level shortcut handler.
window.addEventListener(
  'keydown',
  (e) => {
    if (!_active) {
      return;
    }
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeDialog();
      return;
    }
    if (e.key !== 'Tab') {
      return;
    }
    const items = [..._active.overlay.querySelectorAll(FOCUSABLE)].filter(
      (el) => !el.disabled && el.getClientRects().length > 0
    );
    if (!items.length) {
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const inside = _active.overlay.contains(document.activeElement);
    if (e.shiftKey && (!inside || document.activeElement === first)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
      e.preventDefault();
      first.focus();
    }
  },
  true
);
