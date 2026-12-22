import { loadProviderReadinessState } from '../shared/runtime/providerReadiness.js';
import { PdfReadError, downloadPdf, readPdf } from './pdfDocument.js';
import { parseReaderRoute } from '../shared/runtime/readerPage.js';
import { createLogger } from '../shared/runtime/log.js';

const log = createLogger('reader');

// These views cover the page and need only the saved record.
const RECORD_FRAME_MODES = new Set(['canvas', 'hierarchy', 'tree']);

const LOADING_MESSAGE = 'The PDF is still loading. Try again in a moment.';
const NOT_LOADED_MESSAGE = 'The PDF is not loaded in this tab.';

function fileNameFromUrl(url) {
  const name = new URL(url).pathname.split('/').pop() || '';
  try {
    return decodeURIComponent(name) || url;
  } catch {
    return name;
  }
}

/**
 * The PDF reader page: shows a PDF's text as ordinary HTML so the content-script
 * surfaces (picker, rails, record views) work on it as on any web page.
 *
 * @param {object} deps
 * @param {Document} deps.document
 * @param {string} deps.search Query string of the page.
 * @param {function(): Promise<object>} deps.loadPdfjs
 * @param {string} deps.cMapUrl
 * @param {function(object): {openSelection: Function, openRecordView: Function}} deps.startHost
 * @param {function(string): Promise<ArrayBuffer>} [deps.download]
 * @returns {Promise<void>} Settles once the first load attempt finished.
 */
export async function startReader({
  document,
  search,
  loadPdfjs,
  cMapUrl,
  startHost,
  download = downloadPdf,
}) {
  const { src, key, mode } = parseReaderRoute(search);
  const byId = (id) => document.getElementById(id);
  const titleEl = byId('reader-title');
  const statusEl = byId('reader-status');
  const contentEl = byId('reader-content');
  const pickBtn = byId('reader-pick');
  const fallbackEl = byId('reader-fallback');
  const fileInput = byId('reader-file');

  if (!src) {
    statusEl.textContent = 'No PDF address was given. Open a PDF and use the extension popup.';
    return;
  }

  const fileName = fileNameFromUrl(src);
  titleEl.textContent = fileName;
  document.title = fileName;
  const sourceLink = byId('reader-source');
  sourceLink.href = src;
  sourceLink.hidden = false;

  let unavailableReason = LOADING_MESSAGE;
  const host = startHost({
    getPageUrl: () => src,
    getUnavailableReason: () => unavailableReason,
  });

  function openRequestedView() {
    host.openRecordView(key, mode).catch((err) => {
      log.error('record view error:', err);
      statusEl.textContent = 'Unable to open the saved analysis.';
    });
  }

  function renderPage({ number, total, paragraphs }) {
    statusEl.textContent = `Reading page ${number} of ${total}…`;
    // Saved selectors address blocks through these ids, so every page gets one.
    const section = document.createElement('section');
    section.id = `pdf-page-${number}`;
    for (const text of paragraphs) {
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      section.appendChild(paragraph);
    }
    contentEl.appendChild(section);
  }

  async function load(getData) {
    unavailableReason = LOADING_MESSAGE;
    fallbackEl.hidden = true;
    contentEl.replaceChildren();
    statusEl.textContent = 'Loading PDF…';
    try {
      const [pdfjs, data] = await Promise.all([loadPdfjs(), getData()]);
      const { title } = await readPdf(pdfjs, data, { cMapUrl, onPage: renderPage });
      if (title) {
        titleEl.textContent = title;
        document.title = title;
      }
      statusEl.textContent = '';
      unavailableReason = '';
      pickBtn.disabled = false;
      return true;
    } catch (err) {
      if (!(err instanceof PdfReadError)) log.error('PDF load error:', err);
      contentEl.replaceChildren();
      statusEl.textContent = err?.message || String(err);
      unavailableReason = NOT_LOADED_MESSAGE;
      fallbackEl.hidden = false;
      return false;
    }
  }

  const needsPageText = Boolean(key) && !RECORD_FRAME_MODES.has(mode);

  pickBtn.addEventListener('click', async () => {
    const provider = await loadProviderReadinessState();
    statusEl.textContent = provider.error;
    if (!provider.ready) return;
    try {
      await host.openSelection();
    } catch (err) {
      log.error('selection error:', err);
      statusEl.textContent = 'Unable to start selection.';
    }
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    if ((await load(() => file.arrayBuffer())) && needsPageText) openRequestedView();
  });

  if (key && !needsPageText) openRequestedView();
  if ((await load(() => download(src))) && needsPageText) openRequestedView();
}
