/**
 * @file scripts/icons.js
 * @brief Inline SVG icons backed by the sprite in index.html.
 */
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create an icon element.
 * @param {string} name - Sprite symbol name without the `i-` prefix.
 * @param {string} [className] - Extra classes (for example `icon-sm`).
 * @returns {SVGSVGElement}
 */
export function icon(name, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className ? `icon ${className}` : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

/**
 * Swap the symbol shown by an existing icon (or by the icon inside an element).
 * @param {Element|null} target
 * @param {string} name
 */
export function setIcon(target, name) {
  const use = target?.querySelector?.('use');
  const href = `#i-${name}`;
  if (use && use.getAttribute('href') !== href) {
    use.setAttribute('href', href);
  }
}

/**
 * Set a button's accessible label and tooltip together.
 * @param {HTMLElement|null} button
 * @param {string} label
 */
export function setLabel(button, label) {
  if (!button) {
    return;
  }
  button.title = label;
  button.setAttribute('aria-label', label);
}
