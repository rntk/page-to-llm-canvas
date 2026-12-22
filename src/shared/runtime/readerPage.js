// URL contract of the extension's PDF reader tab, shared by the popup (which
// opens it) and the reader page (which reads it).

import { RAIL_MODE } from './contracts.js';

export const READER_PAGE_PATH = 'reader.html';

const PDF_SOURCE_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const READER_VIEW_MODES = new Set([
  'canvas',
  'hierarchy',
  'tree',
  RAIL_MODE.TOPICS,
  RAIL_MODE.SUMMARIES,
  RAIL_MODE.CHAT,
]);

/**
 * @param {*} url
 * @returns {string} The URL without its fragment, or '' when it cannot be a PDF source.
 */
export function normalizePdfSource(url) {
  try {
    const parsed = new URL(url);
    if (!PDF_SOURCE_PROTOCOLS.has(parsed.protocol)) return '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * @param {string} baseUrl Absolute URL of the reader page.
 * @param {object} target
 * @param {string} target.src URL of the PDF.
 * @param {string} [target.key] Record to open once the reader is up.
 * @param {string} [target.mode] View to open that record in.
 * @returns {string}
 */
export function buildReaderUrl(baseUrl, { src, key, mode }) {
  const url = new URL(baseUrl);
  url.searchParams.set('src', src);
  if (key) {
    url.searchParams.set('key', key);
    url.searchParams.set('mode', mode || 'canvas');
  }
  return url.href;
}

/**
 * @param {string} search Query string of the reader page.
 * @returns {{src: string, key: string, mode: string}} Empty fields when absent or invalid.
 */
export function parseReaderRoute(search) {
  const params = new URLSearchParams(search || '');
  const mode = params.get('mode') || '';
  return {
    src: normalizePdfSource(params.get('src')),
    key: params.get('key') || '',
    mode: READER_VIEW_MODES.has(mode) ? mode : 'canvas',
  };
}

/**
 * The page a tab stands for: a reader tab stands for the PDF it shows.
 *
 * @param {string} tabUrl
 * @param {string} baseUrl Absolute URL of the reader page.
 * @returns {string}
 */
export function resolveReaderSource(tabUrl, baseUrl) {
  if (!tabUrl || !baseUrl || tabUrl.split(/[?#]/)[0] !== baseUrl) return tabUrl || '';
  return parseReaderRoute(new URL(tabUrl).search).src || tabUrl;
}
