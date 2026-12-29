/**
 * @file scripts/youtube-url.js
 * @brief Parse YouTube video, playlist and start-time information from user input.
 */

const VIDEO_ID_RE = /^[\w-]{11}$/;
const YOUTUBE_HOST_RE = /(?:^|\.)(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/;

/**
 * Parse a YouTube URL. The scheme may be omitted, as in a copied "youtube.com/…".
 * @param {string} input
 * @returns {URL|null}
 */
function toYouTubeUrl(input) {
  const text = String(input || '').trim();
  if (!text) {
    return null;
  }
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    const isHttp = url.protocol === 'https:' || url.protocol === 'http:';
    return isHttp && YOUTUBE_HOST_RE.test(url.hostname) ? url : null;
  } catch (_) {
    return null;
  }
}

/**
 * @param {string} input - A video ID or a watch / youtu.be / shorts / live / embed URL.
 * @returns {string|null}
 */
export function parseYouTubeId(input) {
  const text = String(input || '').trim();
  if (VIDEO_ID_RE.test(text)) {
    return text;
  }
  const url = toYouTubeUrl(text);
  if (!url) {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  let id = null;
  if (url.hostname === 'youtu.be') {
    id = parts[0];
  } else {
    id = url.searchParams.get('v');
    if (!id && ['shorts', 'live', 'embed', 'v'].includes(parts[0])) {
      id = parts[1];
    }
  }
  return VIDEO_ID_RE.test(id || '') ? id : null;
}

/**
 * @param {string} input
 * @returns {string|null}
 */
export function parsePlaylistId(input) {
  const list = toYouTubeUrl(input)?.searchParams.get('list');
  return list && /^[\w-]{10,}$/.test(list) ? list : null;
}

/**
 * Read the start position of a URL: t=90, t=90s, t=1h2m3s or start=90.
 * @param {string} input
 * @returns {number|null} Seconds, or null when the URL has no usable start position.
 */
export function parseStartSeconds(input) {
  const params = toYouTubeUrl(input)?.searchParams;
  const value = params?.get('t') || params?.get('start');
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(value || '');
  if (!value || !match) {
    return null;
  }
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  return seconds > 0 ? seconds : null;
}
