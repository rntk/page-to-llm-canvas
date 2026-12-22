import { errorMessage } from '../shared/runtime/errorMessage.js';
import { RAIL_MODE } from '../shared/runtime/contracts.js';
import { createContentSurfaceCoordinator } from './surfaceCoordinator.js';
import { observePageNavigation } from './pageNavigation.js';
import { browserRuntimeMessenger } from '../utils/runtimeMessages.js';
import { createLogger } from '../shared/runtime/log.js';

const log = createLogger();

/**
 * @param {string} mode
 * @returns {boolean} Whether the view shows a saved record without the page's own text.
 */
function isRecordFrameMode(mode) {
  return mode === 'canvas' || mode === 'hierarchy' || mode === 'tree';
}

const dialogs = {
  alert: (...args) => globalThis.alert(...args),
  confirm: (...args) => globalThis.confirm(...args),
};

/**
 * Start the extension's page-side host: it owns the picker, rails and record
 * views of one document and answers the popup's and worker's tab messages.
 *
 * @param {object} [options] Overrides for hosts other than an injected content script.
 * @param {function(string): string} [options.getURL] Resolves extension files.
 * @param {function(): string} [options.getPageUrl] URL saved as the source of
 *   submitted picks; defaults to the document's own.
 * @param {function(): string} [options.getUnavailableReason] Why the page content
 *   cannot be used yet, or '' once it can.
 * @returns {{openSelection: Function, openRecordView: function(string, string): Promise<*>}}
 */
export function startContentHost({
  getURL = (path) => chrome.runtime.getURL(path),
  getPageUrl,
  getUnavailableReason = () => '',
} = {}) {
  const runtimeMessenger = { ...browserRuntimeMessenger, getURL };
  const loadContentModule =
    globalThis.__pagetollmLoadContentModule ?? ((path) => import(/* @vite-ignore */ getURL(path)));
  const surfaces = createContentSurfaceCoordinator({
    document,
    runtimeMessenger,
    dialogs,
    getPageUrl,
    loaders: {
      selection: () => loadContentModule('content-selection.js'),
      inPageRail: () => loadContentModule('content-in-page-rail.js'),
      youTubeRail: () => loadContentModule('content-youtube-rail.js'),
      recordFrame: () => loadContentModule('content-record-frame.js'),
    },
  });

  observePageNavigation({
    document,
    window,
    onPageChange: () => surfaces.handlePageChange(),
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.action) return false;
    if (message.action === 'getPageInfo') {
      sendResponse({ status: 'ok', contentType: document.contentType });
      return false;
    }
    if (message.action === 'startSelection') {
      const unavailable = getUnavailableReason();
      if (unavailable) {
        sendResponse({ status: 'error', error: unavailable });
        return false;
      }
      surfaces
        .openSelection()
        .then((opened) =>
          sendResponse(
            opened === false
              ? { status: 'error', error: 'selection request was superseded' }
              : { status: 'ready' },
          ),
        )
        .catch((err) => sendResponse({ status: 'error', error: err?.message || String(err) }));
      return true;
    }
    if (message.action === 'capturePageText') {
      // Only the extension (project canvas chat) sends this; the text goes back
      // to the worker and nothing is submitted for processing.
      Promise.resolve()
        .then(() => loadContentModule('content-page-text.js'))
        .then((module) => module.capturePageText(document))
        .then((text) => sendResponse({ status: 'ok', text }))
        .catch((err) => sendResponse({ status: 'error', error: err?.message || String(err) }));
      return true;
    }
    if (message.action === 'captureSelectionText') {
      // "Open excerpt in project": the menu's own copy of the selection loses its
      // line breaks, so the worker asks for the page's.
      sendResponse({ status: 'ok', text: String(window.getSelection?.() ?? '') });
      return false;
    }
    if (message.action === 'openRecordView') {
      const key = message.key;
      const mode = message.mode || 'canvas';
      if (!key) {
        sendResponse({ status: 'error', error: 'missing key' });
        return true;
      }
      const unavailable = isRecordFrameMode(mode) ? '' : getUnavailableReason();
      if (unavailable) {
        sendResponse({ status: 'error', error: unavailable });
        return true;
      }
      handleRecordViewRequest({ key }, mode, message.rail)
        .then((opened) =>
          sendResponse(
            opened === false
              ? { status: 'error', error: 'view request was superseded' }
              : { status: 'ok' },
          ),
        )
        .catch((err) => sendResponse({ status: 'error', error: errorMessage(err) }));
      return true;
    }
    return false;
  });

  const extensionOrigin = new URL(getURL('')).origin;

  window.addEventListener('message', (event) => {
    const recordFrame = surfaces.getRecordFrame();
    if (
      !recordFrame ||
      event.source !== recordFrame.contentWindow ||
      event.origin !== extensionOrigin
    ) {
      return;
    }

    const data = event.data;
    if (data?.type === 'pagetollm-close') {
      surfaces.closeActiveSurface();
    } else if (data?.type === 'pagetollm-scroll-to-topic-sentences') {
      const unavailable = getUnavailableReason();
      if (unavailable) {
        dialogs.alert(unavailable);
        return;
      }
      const options = {
        sentenceNumbers: data.sentenceNumbers,
        level: data.level,
        topicPath: data.topicPath,
      };
      void surfaces
        .openRail({ key: data.key }, RAIL_MODE.TOPICS, data.rail, options)
        .catch((err) => {
          log.error('rail error:', err);
          dialogs.alert('PageToLLM: Unable to open this view. Reload the page and try again.');
        });
    }
  });

  async function handleRecordViewRequest(rec, mode, rail) {
    if (mode === 'canvas') {
      return surfaces.openRecordFrame(rec.key);
    }
    if (mode === 'hierarchy' || mode === 'tree') {
      return surfaces.openRecordFrame(rec.key, mode);
    }
    return surfaces.openRail(rec, mode, rail);
  }

  return {
    openSelection: () => surfaces.openSelection(),
    openRecordView: (key, mode) => handleRecordViewRequest({ key }, mode),
  };
}
