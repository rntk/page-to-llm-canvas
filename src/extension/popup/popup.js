import { createThemeController, themeIcon, themeLabel } from '../../shared/runtime/theme.js';
import { createLogger } from '../../shared/runtime/log.js';
import { getYouTubeVideoId } from '../../utils/youtubeTimestamp.js';
import { safeFilenamePart } from '../../utils/safeFilenamePart.js';
import { sendRuntimeMessage, sendTabMessage } from '../../utils/runtimeMessages.js';
import {
  buildReaderUrl,
  normalizePdfSource,
  READER_PAGE_PATH,
  resolveReaderSource,
} from '../../shared/runtime/readerPage.js';
import { MSG } from '../../shared/runtime/messages.js';
import { loadProviderReadinessState } from '../../shared/runtime/providerReadiness.js';
import {
  applyPipelineFailures,
  isInFlightPipelineStatus,
  PIPELINE_STATUS,
  RAIL_MODE,
} from '../../shared/runtime/contracts.js';
import { browserFileHost } from '../../shared/runtime/browserHosts.js';
import {
  isStaleActionResponse,
  STALE_ACTION_MESSAGE,
} from '../../shared/runtime/actionResponses.js';

export {
  providerConfigurationMessage,
  providerReadinessState,
} from '../../shared/runtime/providerReadiness.js';

const log = createLogger('popup:');

const pickBtn = document.getElementById('pick-btn');
const pickHintEl = document.getElementById('pick-hint');
const refreshBtn = document.getElementById('refresh-btn');
const themeBtn = document.getElementById('theme-btn');
const optionsLink = document.getElementById('open-options');
const recordsLink = document.getElementById('open-records');
const hostEl = document.getElementById('active-host');
const recordsEl = document.getElementById('records');
const emptyEl = document.getElementById('empty');
const errorEl = document.getElementById('error');
const countEl = document.getElementById('record-count');

const STORAGE_REFRESH_DEBOUNCE_MS = 300;
const RECORD_INDEX_STORAGE_KEY = 'pagetollm:index';
const RECORD_STORAGE_PREFIX = 'pagetollm:rec:';
const PIPELINE_FAILURE_STORAGE_KEY = 'pagetollm:pipeline-failure-breakers';

let activeTab = null;
let activeHostname = '';
let activePageUrl = '';
// URL of the PDF shown by the browser's own viewer in the active tab, or ''.
let activePdfUrl = '';
let providerReady = false;
let refreshRequestId = 0;
let storageRefreshTimer = null;
let lastRenderedRecordsSignature = '';
// Kept apart so a successful refresh cannot wipe the result of a failed action.
let actionError = '';
let loadError = '';

const pickLabel = pickBtn?.textContent ?? '';
const pickTitle = pickBtn?.title ?? '';
const pickHint = pickHintEl?.textContent ?? '';

function readerPageUrl() {
  return chrome.runtime.getURL?.(READER_PAGE_PATH) || '';
}

/**
 * Whether a tab shows a PDF in the browser's viewer. The page's content type
 * decides; the URL is only a fallback for viewers that content scripts cannot
 * reach, since sites also serve HTML under `.pdf` addresses.
 *
 * @param {{id?: number, url?: string}} tab
 * @returns {Promise<string>} The PDF's URL, or ''.
 */
export async function findPdfUrl(tab) {
  const url = normalizePdfSource(tab?.url);
  if (!url || !tab.id) return '';
  try {
    const info = await sendTabMessage(tab.id, { action: 'getPageInfo' });
    if (info?.contentType) return info.contentType === 'application/pdf' ? url : '';
  } catch (_) {
    /* no content script in this tab */
  }
  return /\.pdf$/i.test(new URL(url).pathname) ? url : '';
}

function applyActivePdf(url) {
  activePdfUrl = url;
  pickBtn.textContent = url ? 'Open PDF in Reader' : pickLabel;
  pickBtn.title = url
    ? 'Open the text of this PDF in a tab where blocks can be picked.'
    : pickTitle;
  if (pickHintEl) {
    pickHintEl.textContent = url ? 'Shows the PDF as a text page you can analyze.' : pickHint;
  }
  pickBtn.disabled = !url && !providerReady;
}

async function openReader(target) {
  try {
    await chrome.tabs.create({
      url: buildReaderUrl(readerPageUrl(), { src: activePdfUrl, ...target }),
      ...(Number.isInteger(activeTab?.index) ? { index: activeTab.index + 1 } : {}),
    });
    window.close();
  } catch (err) {
    setActionError('Unable to open the PDF reader.');
    log.error('open reader failed', err);
  }
}

export async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

export function hostnameFromUrl(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname;
  } catch (_) {
    return '';
  }
}

export function isYouTubeUrl(url) {
  return Boolean(getYouTubeVideoId(url));
}

export function normalizePageUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch (_) {
    return String(url).split('#')[0];
  }
}

export function labelFromUrl(url) {
  if (!url) return 'Unknown page';
  try {
    const parsed = new URL(url);
    const path = parsed.pathname + (parsed.search || '');
    return path.length > 1 ? path : parsed.hostname;
  } catch (_) {
    return String(url).slice(0, 80);
  }
}

export function statusLabel(status) {
  const map = {
    [PIPELINE_STATUS.DONE]: 'Done',
    [PIPELINE_STATUS.PENDING]: 'Pending',
    [PIPELINE_STATUS.SPLITTING]: 'Processing',
    [PIPELINE_STATUS.SUMMARIZING]: 'Processing',
    [PIPELINE_STATUS.ERROR]: 'Error',
    [PIPELINE_STATUS.CANCELLED]: 'Cancelled',
    [PIPELINE_STATUS.NEEDS_ATTENTION]: 'Needs attention',
  };
  return map[status] || status || 'Unknown';
}

let dateFormatter = null;

export function formatDate(ms) {
  if (!ms) return '';
  try {
    dateFormatter ??= new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    return dateFormatter.format(new Date(ms));
  } catch (_) {
    return '';
  }
}

export function getRecordActions(record) {
  const useYouTubeRail = isYouTubeUrl(record && record.sourceUrl);
  const viewActions = [];
  if (record && record.status === PIPELINE_STATUS.DONE) {
    viewActions.push(
      {
        label: 'Canvas',
        mode: 'canvas',
        description: 'Open the saved visual canvas for this page.',
      },
      {
        label: 'Hierarchy',
        mode: 'hierarchy',
        description: 'View the content structure and relationships.',
      },
      {
        label: 'Tree',
        mode: 'tree',
        description: 'Explore topics and their summaries as an expandable tree.',
      },
      {
        label: 'Topics',
        mode: RAIL_MODE.TOPICS,
        ...(useYouTubeRail ? { rail: 'youtube' } : {}),
        description: 'View extracted topics from this analysis.',
      },
      {
        label: 'Summaries',
        mode: RAIL_MODE.SUMMARIES,
        ...(useYouTubeRail ? { rail: 'youtube' } : {}),
        description: 'View generated summaries for selected content.',
      },
      {
        label: 'Chat',
        mode: RAIL_MODE.CHAT,
        ...(useYouTubeRail ? { rail: 'youtube' } : {}),
        description: 'Open chat mode to ask questions about this page.',
      },
    );
  }
  const manageActions = [
    {
      kind: 'message',
      label: 'Reprocess',
      className: 'warning',
      messageType: MSG.reprocessRecord,
      confirmMessage: 'Reprocess this analysis? Existing results will be overwritten.',
      failureMessage: 'Reprocess failed',
      description: 'Run this analysis again and overwrite existing results.',
    },
  ];

  if (
    record &&
    (record.status === PIPELINE_STATUS.ERROR || record.status === PIPELINE_STATUS.CANCELLED)
  ) {
    manageActions.unshift({
      kind: 'message',
      label: 'Retry',
      className: 'primary-action',
      messageType: MSG.retryRecord,
      failureMessage: 'Retry failed',
      description: 'Resume this analysis from the point where processing stopped.',
    });
  } else if (record && record.status === PIPELINE_STATUS.NEEDS_ATTENTION) {
    manageActions.unshift({
      kind: 'message',
      label: 'Retry',
      className: 'primary-action',
      messageType: MSG.resolveSummaryErrors,
      message: { action: 'retry' },
      failureMessage: 'Retry failed',
      description: 'Retry the summaries that failed without opening the error details.',
    });
  }

  // Records with no summaries (global toggle) or a skipped failed summary get a
  // one-shot action filling only missing work from stored topics (same as Options).
  if (
    record &&
    record.status === PIPELINE_STATUS.DONE &&
    (record.summariesDisabled || record.summariesIncomplete)
  ) {
    manageActions.push({
      kind: 'message',
      label: 'Generate summaries',
      messageType: MSG.generateRecordSummaries,
      failureMessage: 'Generate summaries failed',
      description:
        'Generate summaries from the already-computed topics, without reprocessing the page.',
    });
  }

  if (record && isInFlightPipelineStatus(record.status)) {
    manageActions.push({
      kind: 'message',
      label: 'Stop',
      className: 'danger',
      messageType: MSG.cancelRecordProcessing,
      confirmMessage:
        'Stop processing this record? Current queued work for this page will be cancelled.',
      failureMessage: 'Failed to stop processing record',
      description: 'Cancel the processing currently queued for this page.',
    });
  }

  manageActions.push({
    kind: 'export',
    label: 'Export data',
    messageType: MSG.getRecord,
    failureMessage: 'Export failed',
    description: 'Download this saved analysis as a JSON file.',
  });

  manageActions.push({
    kind: 'message',
    label: 'Delete',
    className: 'danger',
    messageType: MSG.deleteRecord,
    confirmMessage: 'Delete this record?',
    failureMessage: 'Delete failed',
    description: 'Remove this saved analysis from the extension.',
  });

  if (isInFlightPipelineStatus(record?.status)) {
    return manageActions.filter((action) => action.messageType === MSG.cancelRecordProcessing);
  }

  return [...viewActions.map((action) => ({ kind: 'view', ...action })), ...manageActions];
}

export function filterRecordsForActivePage(records, activePageUrl) {
  const items = Array.isArray(records) ? records : [];
  if (!activePageUrl) return items;
  return items.filter((record) => urlsMatchActivePage(record && record.sourceUrl, activePageUrl));
}

function urlsMatchActivePage(sourceUrl, activePageUrl) {
  const normalizedSourceUrl = normalizePageUrl(sourceUrl);
  const normalizedActivePageUrl = normalizePageUrl(activePageUrl);
  if (!normalizedSourceUrl || !normalizedActivePageUrl) return false;

  const sourceYouTubeId = getYouTubeVideoId(normalizedSourceUrl);
  const activeYouTubeId = getYouTubeVideoId(normalizedActivePageUrl);
  if (sourceYouTubeId && activeYouTubeId) return sourceYouTubeId === activeYouTubeId;

  return normalizedSourceUrl === normalizedActivePageUrl;
}

export function responseErrorMessage(response, fallback) {
  if (isStaleActionResponse(response)) return STALE_ACTION_MESSAGE;
  return (response && response.error) || fallback;
}

function renderError() {
  const message = actionError || loadError;
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

function setActionError(message) {
  actionError = message;
  renderError();
}

// Records-load and provider-readiness errors; a later successful refresh clears them.
function setLoadError(message) {
  loadError = message;
  renderError();
}

function setLoading() {
  recordsEl.replaceChildren();
  emptyEl.hidden = true;
  countEl.textContent = '';
  lastRenderedRecordsSignature = '';
  actionError = '';
  setLoadError('');
}

/**
 * Finds the window of an already-open options tab, if there is one.
 *
 * @returns {Window | null} The live options page window, or null when closed.
 */
function findOpenOptionsView() {
  try {
    const views = chrome.extension?.getViews?.({ type: 'tab' }) || [];
    return views.find((view) => view?.location?.pathname?.endsWith('/options.html')) || null;
  } catch (_) {
    return null;
  }
}

function openOptionsPage(hash = '') {
  if (hash) {
    // Reuse an open options tab: it re-reads the hash on `hashchange` to switch
    // sections, and openOptionsPage() focuses the existing tab.
    const openView = findOpenOptionsView();
    if (openView && chrome.runtime.openOptionsPage) {
      openView.location.hash = hash;
      return chrome.runtime.openOptionsPage();
    }
    const url = chrome.runtime.getURL(`options.html${hash}`);
    if (chrome.tabs?.create) return chrome.tabs.create({ url });
    window.open(url);
    return undefined;
  }
  if (chrome.runtime.openOptionsPage) {
    return chrome.runtime.openOptionsPage();
  }
  window.open(chrome.runtime.getURL('options.html'));
  return undefined;
}

async function openRecordView(key, mode, rail) {
  if (!activeTab || !activeTab.id) return;
  setActionError('');
  if (activePdfUrl) {
    await openReader({ key, mode });
    return;
  }
  try {
    const message = { action: 'openRecordView', key, mode };
    if (rail) message.rail = rail;
    const response = await sendTabMessage(activeTab.id, message);
    if (response && response.status === 'error') {
      setActionError(responseErrorMessage(response, 'Unable to open saved analysis'));
      return;
    }
    window.close();
  } catch (err) {
    setActionError('Unable to open this view on the current page.');
    log.error('openRecordView failed', err);
  }
}

function addActionHint(button, label, description) {
  if (!description) return;
  button.title = description;
  button.setAttribute('aria-label', `${label}: ${description}`);
}

function makeAction(label, key, mode, description, isPrimary = false, rail) {
  const button = document.createElement('button');
  button.className = isPrimary ? 'action primary-action' : 'action';
  button.type = 'button';
  button.textContent = label;
  addActionHint(button, label, description);
  button.addEventListener('click', () => openRecordView(key, mode, rail));
  return button;
}

export async function handleExportAction(
  action,
  key,
  { runtimeMessage, onError, fileHost = browserFileHost },
) {
  try {
    const response = await runtimeMessage({ type: action.messageType, key });
    if (!response || !response.ok || !response.record) {
      onError(responseErrorMessage(response, action.failureMessage));
      return;
    }
    fileHost.downloadJson(`pagetollm-data-${safeFilenamePart(key)}.json`, response.record);
  } catch (err) {
    onError(err.message || String(err));
  }
}

export async function handleMessageAction(
  action,
  key,
  { confirm, runtimeMessage, onSuccess, onError },
) {
  try {
    // Await the in-popup dialog: native confirm() can be suppressed in an
    // extension popup and silently return false.
    if (action.confirmMessage && !(await confirm(action.confirmMessage))) return;
    const response = await runtimeMessage({
      ...(action.message || {}),
      type: action.messageType,
      key,
    });
    if (!response || !response.ok || isStaleActionResponse(response)) {
      onError(responseErrorMessage(response, action.failureMessage));
      return;
    }
    await onSuccess();
  } catch (err) {
    onError(err.message || String(err));
  }
}

function makeExportAction(action, key) {
  const button = document.createElement('button');
  button.className = 'action';
  button.type = 'button';
  button.textContent = action.label;
  addActionHint(button, action.label, action.description);
  button.addEventListener('click', () => {
    setActionError('');
    return handleExportAction(action, key, {
      runtimeMessage: sendRuntimeMessage,
      onError: setActionError,
    });
  });
  return button;
}

function makeMessageAction(action, key) {
  const button = document.createElement('button');
  button.className = ['action', action.className].filter(Boolean).join(' ');
  button.type = 'button';
  button.textContent = action.label;
  addActionHint(button, action.label, action.description);
  button.addEventListener('click', async () => {
    button.disabled = true;
    setActionError('');
    try {
      await handleMessageAction(action, key, {
        confirm: (message) => confirmPopupAction(message, action),
        runtimeMessage: sendRuntimeMessage,
        onSuccess: () => refreshRecords(),
        onError: setActionError,
      });
    } finally {
      button.disabled = false;
      if (button.isConnected) button.focus();
    }
  });
  return button;
}

function confirmPopupAction(message, action) {
  const dialog = document.createElement('dialog');
  dialog.className = 'action-confirmation';
  dialog.setAttribute('aria-labelledby', 'action-confirmation-message');

  const prompt = document.createElement('p');
  prompt.id = 'action-confirmation-message';
  prompt.textContent = message;
  const buttons = document.createElement('div');
  buttons.className = 'action-group';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'action';
  cancel.textContent = 'Cancel';
  const accept = document.createElement('button');
  accept.type = 'button';
  accept.className = ['action', action.className].filter(Boolean).join(' ');
  accept.textContent = action.label;
  buttons.append(cancel, accept);
  dialog.append(prompt, buttons);
  document.body.appendChild(dialog);

  return new Promise((resolve, reject) => {
    const finish = (confirmed) => {
      dialog.remove();
      resolve(confirmed);
    };
    cancel.addEventListener('click', () => finish(false));
    accept.addEventListener('click', () => finish(true));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(false);
    });
    try {
      dialog.showModal();
    } catch (err) {
      dialog.remove();
      reject(err);
    }
  });
}

export function buildRecordDisplayData(records) {
  const items = Array.isArray(records) ? records : [];
  return {
    count: items.length,
    isEmpty: items.length === 0,
    records: items.map((record) => ({
      key: record.key,
      label: labelFromUrl(record.sourceUrl),
      sourceUrl: record.sourceUrl || '',
      snippet: record.snippet || '',
      date: formatDate(record.createdAt),
      status: record.status || 'unknown',
      badge: statusLabel(record.status),
      notice:
        record.pipelineFailure?.message ||
        (record.status === PIPELINE_STATUS.DONE && record.resplitNotice) ||
        '',
      actions: getRecordActions(record),
    })),
  };
}

function renderRecords(records, { force = false } = {}) {
  const data = buildRecordDisplayData(records);
  const signature = JSON.stringify(data);
  if (!force && signature === lastRenderedRecordsSignature) return false;

  recordsEl.replaceChildren();
  countEl.textContent = data.count ? String(data.count) : '';
  emptyEl.hidden = !data.isEmpty;

  data.records.forEach((display) => {
    const item = document.createElement('li');
    item.className = 'record';

    const copy = document.createElement('div');
    copy.className = 'copy';

    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = display.label;
    label.title = display.sourceUrl;

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [display.date, display.notice].filter(Boolean).join(' · ');

    copy.appendChild(label);
    if (display.snippet) {
      const snippet = document.createElement('div');
      snippet.className = 'snippet';
      snippet.textContent = display.snippet;
      snippet.title = display.snippet;
      copy.appendChild(snippet);
    }
    copy.appendChild(meta);

    const isClickableStatus =
      display.status === PIPELINE_STATUS.NEEDS_ATTENTION ||
      display.status === PIPELINE_STATUS.ERROR ||
      display.status === PIPELINE_STATUS.CANCELLED;
    const badge = document.createElement(isClickableStatus ? 'button' : 'span');
    badge.className = `badge ${display.status}`;
    badge.textContent = display.badge;
    if (isClickableStatus) {
      badge.type = 'button';
      badge.classList.add('status-button');
      badge.title =
        display.status === PIPELINE_STATUS.NEEDS_ATTENTION
          ? 'Open Options to review failed summaries and retry or skip'
          : 'Open Options to view the error and retry';
      badge.addEventListener('click', () => void openOptionsPage('#records'));
    }

    const actions = document.createElement('div');
    actions.className = 'actions';

    const viewGroup = document.createElement('div');
    viewGroup.className = 'action-group view';
    const manageGroup = document.createElement('div');
    manageGroup.className = 'action-group manage';

    let primaryAssigned = false;
    display.actions.forEach((action) => {
      if (action.kind === 'view') {
        const isPrimary = !primaryAssigned;
        primaryAssigned = true;
        viewGroup.appendChild(
          makeAction(
            action.label,
            display.key,
            action.mode,
            action.description,
            isPrimary,
            action.rail,
          ),
        );
      } else if (action.kind === 'export') {
        manageGroup.appendChild(makeExportAction(action, display.key));
      } else {
        manageGroup.appendChild(makeMessageAction(action, display.key));
      }
    });

    actions.appendChild(viewGroup);
    if (manageGroup.childElementCount > 0) actions.appendChild(manageGroup);

    item.appendChild(copy);
    item.appendChild(badge);
    item.appendChild(actions);
    recordsEl.appendChild(item);
  });
  lastRenderedRecordsSignature = signature;
  return true;
}

async function refreshProviderReadiness() {
  applyProviderReadinessState(await loadProviderReadinessState());
}

function applyProviderReadinessState(state) {
  providerReady = state.ready;
  // Reading a PDF needs no provider; the reader's own picks do.
  pickBtn.disabled = state.disabled && !activePdfUrl;
  setLoadError(state.error);
}

async function refreshRecords({ showLoading = false, forceRender = false } = {}) {
  const requestId = ++refreshRequestId;
  if (showLoading) setLoading();

  try {
    const tabPromise = getActiveTab();
    const recordsPromise = sendRuntimeMessage({ type: MSG.listRecords });
    const providerPromise = loadProviderReadinessState();
    // Register rejection handlers now: tab lookup can take longer than a
    // failed background request, and the tab result should still be painted.
    const resultsPromise = Promise.allSettled([tabPromise, recordsPromise, providerPromise]);

    const nextActiveTab = await tabPromise;
    if (requestId !== refreshRequestId) return;

    activeTab = nextActiveTab;
    const pageUrl = resolveReaderSource(activeTab?.url, readerPageUrl());
    activePageUrl = normalizePageUrl(pageUrl);
    activeHostname = hostnameFromUrl(pageUrl);
    hostEl.textContent = activeHostname || 'Current page';
    hostEl.title = pageUrl;
    // Not awaited: a tab that never answers must not hold up the records.
    void findPdfUrl(activeTab).then((url) => {
      if (requestId === refreshRequestId) applyActivePdf(url);
    });

    const [, recordsResult, providerResult] = await resultsPromise;
    if (requestId !== refreshRequestId) return;
    if (recordsResult.status === 'rejected') throw recordsResult.reason;
    if (providerResult.status === 'rejected') throw providerResult.reason;

    const response = recordsResult.value;
    const providerState = providerResult.value;
    if (!response || !response.ok || !Array.isArray(response.items)) {
      setLoadError(responseErrorMessage(response, 'Unable to load saved analyses'));
      return;
    }
    const visibleItems = applyPipelineFailures(response.items, response.pipelineFailures);
    const matching = filterRecordsForActivePage(visibleItems, activePageUrl);
    renderRecords(matching, { force: forceRender });
    applyProviderReadinessState(providerState);
  } catch (err) {
    if (requestId !== refreshRequestId) return;
    setLoadError(err?.message || String(err));
  }
}

pickBtn.addEventListener('click', async () => {
  // Resolve into a local, not module-scoped `activeTab`: refreshRecords() owns
  // that (guarded by `refreshRequestId`), and a racing click would clobber it.
  setActionError('');
  if (activePdfUrl) {
    await openReader();
    return;
  }
  try {
    const tab = activeTab || (await getActiveTab());
    if (!tab || !tab.id) {
      window.close();
      return;
    }
    await refreshProviderReadiness();
    if (!providerReady) return;
    const response = await sendTabMessage(tab.id, { action: 'startSelection' });
    if (response && response.status === 'error') {
      setActionError(responseErrorMessage(response, 'Unable to start selection'));
      return;
    }
    window.close();
  } catch (err) {
    setActionError('Unable to start selection on this page.');
    log.error('startSelection failed', err);
  }
});

refreshBtn.addEventListener('click', () =>
  refreshRecords({ showLoading: true, forceRender: true }),
);

optionsLink.addEventListener('click', () => {
  void openOptionsPage();
});

recordsLink.addEventListener('click', () => {
  void openOptionsPage('#records');
});

try {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (!changes || typeof changes !== 'object') return;
    const keys = Object.keys(changes);
    const recordsChanged =
      areaName === 'local' &&
      keys.some((key) => key === RECORD_INDEX_STORAGE_KEY || key.startsWith(RECORD_STORAGE_PREFIX));
    const pipelineFailuresChanged =
      areaName === 'session' && Object.hasOwn(changes, PIPELINE_FAILURE_STORAGE_KEY);
    if (!recordsChanged && !pipelineFailuresChanged) return;
    if (storageRefreshTimer) clearTimeout(storageRefreshTimer);
    storageRefreshTimer = setTimeout(() => {
      storageRefreshTimer = null;
      void refreshRecords();
    }, STORAGE_REFRESH_DEBOUNCE_MS);
  });
} catch (_) {
  /* noop */
}

export function setupThemeToggle(controller = createThemeController()) {
  if (!themeBtn) return controller;
  controller.subscribe((state) => {
    themeBtn.textContent = themeIcon(state.preference);
    const label = `Theme: ${themeLabel(state.preference)}`;
    themeBtn.title = `${label} (click to change)`;
    themeBtn.setAttribute('aria-label', label);
  });
  themeBtn.addEventListener('click', () => {
    void controller.cycle();
  });
  void controller.init();
  return controller;
}

setupThemeToggle();

void refreshRecords({ showLoading: true, forceRender: true });
