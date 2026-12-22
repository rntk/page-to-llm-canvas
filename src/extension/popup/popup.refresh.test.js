// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installPopupDom } from '../../../test/fakes/popupDomFake.mjs';

const records = [
  {
    key: 'old-record',
    sourceUrl: 'https://old.example/article',
    createdAt: 1,
    status: 'done',
  },
  {
    key: 'new-record',
    sourceUrl: 'https://new.example/article',
    createdAt: 2,
    status: 'done',
  },
];

function installChrome() {
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn((message, callback) => {
        if (message.type === 'listRecords') callback({ ok: true, items: records });
        else if (message.type === 'listProviders') {
          callback({ ok: true, providers: [{ id: 'provider-1' }], activeId: 'provider-1' });
        } else callback({ ok: true });
      }),
      lastError: null,
      openOptionsPage: vi.fn(),
      getURL: vi.fn((path) => path),
    },
    tabs: {
      query: vi.fn(),
      sendMessage: vi.fn((_tabId, _message, callback) => callback({ status: 'ok' })),
    },
    storage: {
      local: {
        get: vi.fn((_keys, callback) => callback({})),
        set: vi.fn((_items, callback) => callback?.()),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  });
}

async function waitForText(id, expected) {
  await vi.waitFor(() => expect(document.getElementById(id).textContent).toBe(expected));
}

describe('popup refresh integration', () => {
  afterEach(() => vi.unstubAllGlobals());

  beforeEach(() => {
    vi.resetModules();
    installPopupDom();
    installChrome();
  });

  it('deletes a record only after accepting the in-popup confirmation and refreshes the list', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    const nativeConfirm = vi.fn(() => false);
    vi.stubGlobal('confirm', nativeConfirm);
    let savedRecords = [records[0]];
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message.type === 'listRecords') callback({ ok: true, items: savedRecords });
      else if (message.type === 'listProviders') {
        callback({ ok: true, providers: [{ id: 'provider-1' }], activeId: 'provider-1' });
      } else if (message.type === 'deleteRecord') {
        savedRecords = [];
        callback({ ok: true });
      }
    });

    await import('./popup.js');
    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
    const deleteButton = [...document.querySelectorAll('#records button')].find(
      (button) => button.textContent === 'Delete',
    );
    deleteButton.click();
    const dialog = document.querySelector('dialog');
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain('Delete this record?');
    expect(savedRecords).toHaveLength(1);
    expect(nativeConfirm).not.toHaveBeenCalled();
    dialog.querySelector('.danger').click();

    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(0));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      { type: 'deleteRecord', key: 'old-record' },
      expect.any(Function),
    );
    expect(document.getElementById('empty').hidden).toBe(false);
    expect(document.querySelector('dialog')).toBeNull();
  });

  it.each(['Cancel', 'Escape'])(
    'keeps the record when confirmation is dismissed with %s',
    async (dismissal) => {
      chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
      await import('./popup.js');
      await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
      const deleteButton = [...document.querySelectorAll('#records button')].find(
        (button) => button.textContent === 'Delete',
      );
      deleteButton.click();
      const dialog = document.querySelector('dialog');
      if (dismissal === 'Cancel') dialog.querySelector('button').click();
      else dialog.dispatchEvent(new Event('cancel', { cancelable: true }));

      await vi.waitFor(() => expect(deleteButton.disabled).toBe(false));
      expect(document.querySelector('dialog')).toBeNull();
      expect(document.querySelectorAll('#records .record')).toHaveLength(1);
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'deleteRecord' }),
        expect.any(Function),
      );
      expect(document.activeElement).toBe(deleteButton);
    },
  );

  describe('PDF tabs', () => {
    const PDF_URL = 'https://old.example/article';
    const READER = 'chrome-extension://abc/reader.html';

    function installPdfTab({ url = PDF_URL, contentType, unreachable = false } = {}) {
      chrome.runtime.getURL.mockImplementation((path) => `chrome-extension://abc/${path}`);
      chrome.tabs.create = vi.fn(async () => ({}));
      chrome.tabs.query.mockResolvedValue([{ id: 1, index: 4, url }]);
      chrome.tabs.sendMessage.mockImplementation((_tabId, _message, callback) => {
        if (unreachable) chrome.runtime.lastError = { message: 'no receiver' };
        callback(unreachable ? undefined : { status: 'ok', contentType });
        chrome.runtime.lastError = null;
      });
      vi.spyOn(window, 'close').mockImplementation(() => {});
    }

    it('opens the reader for picks and saved views', async () => {
      installPdfTab({ contentType: 'application/pdf' });
      await import('./popup.js');
      await waitForText('pick-btn', 'Open PDF in Reader');
      document.getElementById('pick-btn').click();
      await vi.waitFor(() =>
        expect(chrome.tabs.create).toHaveBeenCalledWith({
          url: `${READER}?src=${encodeURIComponent(PDF_URL)}`,
          index: 5,
        }),
      );
      await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
      [...document.querySelectorAll('#records button')]
        .find((button) => button.textContent === 'Topics')
        .click();
      await vi.waitFor(() =>
        expect(chrome.tabs.create).toHaveBeenLastCalledWith({
          url: `${READER}?src=${encodeURIComponent(PDF_URL)}&key=old-record&mode=topics`,
          index: 5,
        }),
      );
    });

    it('trusts the content type over the address, which is only a fallback', async () => {
      installPdfTab({ url: 'https://old.example/a.pdf', contentType: 'text/html' });
      const { findPdfUrl } = await import('./popup.js');
      const tab = { id: 1, url: 'https://old.example/a.pdf#page=2' };
      expect(await findPdfUrl(tab)).toBe('');
      installPdfTab({ unreachable: true });
      expect(await findPdfUrl(tab)).toBe('https://old.example/a.pdf');
      expect(await findPdfUrl({ id: 1, url: PDF_URL })).toBe('');
      expect(await findPdfUrl({ id: 1, url: 'chrome://newtab/' })).toBe('');
    });

    it('lists the records of the PDF a reader tab shows', async () => {
      installPdfTab({
        url: `${READER}?src=${encodeURIComponent(PDF_URL)}`,
        contentType: 'text/html',
      });
      await import('./popup.js');
      await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
      expect(document.getElementById('active-host').textContent).toBe('old.example');
      expect(document.getElementById('pick-btn').textContent).not.toBe('Open PDF in Reader');
    });
  });

  it('restores focus after a non-confirming action fails', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    const defaultSendMessage = chrome.runtime.sendMessage.getMockImplementation();
    let completeAction;
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message.type === 'listRecords') {
        callback({ ok: true, items: [{ ...records[0], summariesDisabled: true }] });
      } else if (message.type === 'generateRecordSummaries') {
        completeAction = callback;
      } else defaultSendMessage(message, callback);
    });

    await import('./popup.js');
    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
    const button = [...document.querySelectorAll('#records button')].find(
      (element) => element.textContent === 'Generate summaries',
    );
    button.focus();
    button.click();
    expect(button.disabled).toBe(true);
    // Model Chrome blurring a disabled button; happy-dom retains focus here.
    button.blur();
    completeAction({ ok: false, error: 'Summary generation failed' });

    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(document.getElementById('error').textContent).toBe('Summary generation failed');
    expect(document.activeElement).toBe(button);
  });

  it('shows an initial active-tab lookup failure through the popup error state', async () => {
    chrome.tabs.query.mockRejectedValue(new Error('Unable to inspect the active tab'));

    await import('./popup.js');

    await waitForText('error', 'Unable to inspect the active tab');
    expect(document.getElementById('error').hidden).toBe(false);
    expect(document.getElementById('records').children).toHaveLength(0);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'listRecords' }),
      expect.any(Function),
    );
  });

  it('starts tab, record, and provider lookups before any of them resolves', async () => {
    let resolveTabQuery;
    chrome.tabs.query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTabQuery = resolve;
        }),
    );

    await import('./popup.js');

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'listRecords' }),
      expect.any(Function),
    );
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'listProviders' }),
      expect.any(Function),
    );

    resolveTabQuery([{ id: 1, url: 'https://new.example/article' }]);
    await waitForText('active-host', 'new.example');
  });

  it('updates the hostname before reporting a records request failure', async () => {
    chrome.tabs.query.mockResolvedValueOnce([{ id: 1, url: 'https://old.example/article' }]);
    await import('./popup.js');
    await waitForText('active-host', 'old.example');

    chrome.tabs.query.mockResolvedValueOnce([{ id: 2, url: 'https://new.example/article' }]);
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message.type === 'listRecords') {
        chrome.runtime.lastError = { message: 'Records request failed' };
        callback();
        chrome.runtime.lastError = null;
      } else if (message.type === 'listProviders') {
        callback({ ok: true, providers: [{ id: 'provider-1' }], activeId: 'provider-1' });
      }
    });

    document.getElementById('refresh-btn').click();

    await waitForText('error', 'Records request failed');
    expect(document.getElementById('active-host').textContent).toBe('new.example');
    expect(document.getElementById('active-host').title).toBe('https://new.example/article');
  });

  it('renders the no-active-tab fallback without treating it as an error', async () => {
    chrome.tabs.query.mockResolvedValue([]);

    await import('./popup.js');

    await waitForText('active-host', 'Current page');
    expect(document.getElementById('active-host').title).toBe('');
    expect(document.getElementById('error').textContent).toBe('');
    expect(document.getElementById('error').hidden).toBe(true);
    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(2));
  });

  it('updates active-page details and reports a later refresh lookup failure', async () => {
    chrome.tabs.query.mockResolvedValueOnce([
      { id: 1, url: 'https://old.example/article#section' },
    ]);

    await import('./popup.js');

    await waitForText('active-host', 'old.example');
    expect(document.getElementById('active-host').title).toBe(
      'https://old.example/article#section',
    );
    await vi.waitFor(() =>
      expect(document.querySelector('#records .label')?.textContent).toBe('/article'),
    );

    chrome.tabs.query.mockRejectedValueOnce(new Error('Tab query failed during refresh'));
    document.getElementById('refresh-btn').click();

    await waitForText('error', 'Tab query failed during refresh');
    expect(document.getElementById('records').children).toHaveLength(0);
    expect(document.getElementById('record-count').textContent).toBe('');
  });

  it('does not let a stale tab query replace the tab selected by a newer refresh', async () => {
    chrome.tabs.query.mockResolvedValueOnce([{ id: 1, url: 'https://old.example/article' }]);
    await import('./popup.js');
    await waitForText('active-host', 'old.example');

    let resolveStaleQuery;
    chrome.tabs.query
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleQuery = resolve;
          }),
      )
      .mockResolvedValueOnce([{ id: 2, url: 'https://new.example/article' }]);

    document.getElementById('refresh-btn').click();
    document.getElementById('refresh-btn').click();
    await waitForText('active-host', 'new.example');
    await vi.waitFor(() =>
      expect(document.querySelector('#records .label')?.title).toBe('https://new.example/article'),
    );

    resolveStaleQuery([{ id: 99, url: 'https://stale.example/article' }]);
    await Promise.resolve();
    await Promise.resolve();

    chrome.tabs.sendMessage.mockClear();
    document.getElementById('pick-btn').click();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1));
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      2,
      { action: 'startSelection' },
      expect.any(Function),
    );
    expect(document.getElementById('active-host').textContent).toBe('new.example');
  });

  it('debounces relevant record storage changes and ignores unrelated keys and areas', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    await import('./popup.js');
    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
    const initialListCalls = chrome.runtime.sendMessage.mock.calls.filter(
      ([message]) => message.type === 'listRecords',
    ).length;
    const listener = chrome.storage.onChanged.addListener.mock.calls[0][0];
    vi.useFakeTimers();

    listener({ 'pagetollm:chats:record:index': { newValue: {} } }, 'local');
    listener({ 'pagetollm:llm:providers': { newValue: {} } }, 'local');
    listener({ 'pagetollm:rec:record:meta': { newValue: {} } }, 'sync');
    await vi.advanceTimersByTimeAsync(500);
    expect(
      chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === 'listRecords'),
    ).toHaveLength(initialListCalls);

    listener({ 'pagetollm:index': { newValue: {} } }, 'local');
    listener({ 'pagetollm:rec:record:meta': { newValue: {} } }, 'local');
    await vi.advanceTimersByTimeAsync(299);
    expect(
      chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === 'listRecords'),
    ).toHaveLength(initialListCalls);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() =>
      expect(
        chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === 'listRecords'),
      ).toHaveLength(initialListCalls + 1),
    );
    vi.useRealTimers();
  });

  it('refreshes records when session pipeline failure state changes', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    await import('./popup.js');
    await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
    const initialListCalls = chrome.runtime.sendMessage.mock.calls.filter(
      ([message]) => message.type === 'listRecords',
    ).length;
    const listener = chrome.storage.onChanged.addListener.mock.calls[0][0];
    vi.useFakeTimers();

    listener({ 'pagetollm:pipeline-failure-breakers': { newValue: {} } }, 'session');
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() =>
      expect(
        chrome.runtime.sendMessage.mock.calls.filter(([message]) => message.type === 'listRecords'),
      ).toHaveLength(initialListCalls + 1),
    );
    vi.useRealTimers();
  });

  it('shows a pick-button error when the active-tab lookup rejects', async () => {
    await import('./popup.js');
    await vi.waitFor(() => expect(chrome.tabs.query).toHaveBeenCalled());
    chrome.tabs.query.mockRejectedValueOnce(new Error('Active tab lookup failed'));
    document.getElementById('pick-btn').click();
    await waitForText('error', 'Unable to start selection on this page.');
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('shows a pick-button error when sending the selection message rejects', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    await import('./popup.js');
    await vi.waitFor(() =>
      expect(document.getElementById('active-host').textContent).toBe('old.example'),
    );
    chrome.tabs.sendMessage.mockImplementationOnce((_tabId, _message, callback) => {
      chrome.runtime.lastError = { message: 'Could not establish connection' };
      callback();
      chrome.runtime.lastError = null;
    });

    document.getElementById('pick-btn').click();

    await waitForText('error', 'Unable to start selection on this page.');
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      { action: 'startSelection' },
      expect.any(Function),
    );
  });

  it('shows an error returned by the content script when starting selection', async () => {
    chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
    await import('./popup.js');
    await vi.waitFor(() =>
      expect(document.getElementById('active-host').textContent).toBe('old.example'),
    );
    chrome.tabs.sendMessage.mockImplementationOnce((_tabId, _message, callback) =>
      callback({ status: 'error', error: 'Selection is unavailable on this page' }),
    );

    document.getElementById('pick-btn').click();

    await waitForText('error', 'Selection is unavailable on this page');
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      { action: 'startSelection' },
      expect.any(Function),
    );
  });

  describe('error state', () => {
    const exportError = 'Export failed for this record';
    let providers;
    let exportResponse;
    let savedRecords;

    beforeEach(() => {
      providers = [{ id: 'provider-1' }];
      exportResponse = { ok: false, error: exportError };
      savedRecords = [records[0]];
      chrome.tabs.query.mockResolvedValue([{ id: 1, url: records[0].sourceUrl }]);
      chrome.runtime.sendMessage.mockImplementation((message, callback) => {
        if (message.type === 'listRecords') callback({ ok: true, items: savedRecords });
        else if (message.type === 'listProviders') {
          callback({ ok: true, providers, activeId: 'provider-1' });
        } else if (message.type === 'getRecord') callback(exportResponse);
      });
    });

    afterEach(() => vi.useRealTimers());

    const errorText = () => document.getElementById('error').textContent;

    function clickExport() {
      [...document.querySelectorAll('#records button')]
        .find((button) => button.textContent === 'Export data')
        .click();
    }

    async function openPopup() {
      await import('./popup.js');
      await vi.waitFor(() => expect(document.querySelectorAll('#records .record')).toHaveLength(1));
    }

    // Changes the snippet so the test can tell when the refresh has been applied.
    async function refreshFromStorage(snippet) {
      savedRecords = [{ ...records[0], snippet }];
      const listener = chrome.storage.onChanged.addListener.mock.calls[0][0];
      listener({ 'pagetollm:index': { newValue: {} } }, 'local');
      await vi.waitFor(() =>
        expect(document.querySelector('#records .snippet')?.textContent).toBe(snippet),
      );
    }

    it('keeps an action error through a storage-triggered refresh', async () => {
      await openPopup();
      clickExport();
      await waitForText('error', exportError);

      await refreshFromStorage('updated');

      expect(errorText()).toBe(exportError);
      expect(document.getElementById('error').hidden).toBe(false);
    });

    it('clears a provider error after a successful background refresh', async () => {
      providers = [];
      await openPopup();
      expect(errorText()).toContain('No LLM provider configured');

      providers = [{ id: 'provider-1' }];
      await refreshFromStorage('updated');

      expect(errorText()).toBe('');
      expect(document.getElementById('error').hidden).toBe(true);
      expect(document.getElementById('pick-btn').disabled).toBe(false);
    });

    it('clears the old action error when a new action starts', async () => {
      await openPopup();
      clickExport();
      await waitForText('error', exportError);

      // Cancelling the confirmation means no follow-up refresh can clear it instead.
      [...document.querySelectorAll('#records button')]
        .find((button) => button.textContent === 'Delete')
        .click();
      document.querySelector('dialog button').click();

      expect(errorText()).toBe('');
      expect(document.getElementById('error').hidden).toBe(true);
    });

    it('shows the action error first, then the provider error once it clears', async () => {
      await openPopup();
      clickExport();
      await waitForText('error', exportError);

      providers = [];
      await refreshFromStorage('updated');
      expect(errorText()).toBe(exportError);
      expect(document.getElementById('pick-btn').disabled).toBe(true);

      exportResponse = { ok: true };
      clickExport();
      expect(errorText()).toContain('No LLM provider configured');
    });

    it('shows the provider error when the pick button finds the provider not ready', async () => {
      await openPopup();
      clickExport();
      await waitForText('error', exportError);

      providers = [];
      chrome.tabs.sendMessage.mockClear();
      document.getElementById('pick-btn').click();

      await vi.waitFor(() => expect(errorText()).toContain('No LLM provider configured'));
      expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    });
  });
});
