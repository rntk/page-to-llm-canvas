// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { act } from 'react';
import { selectRailMode } from './rails/shared/railModeTestUtils.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let messageListener = null;
let postMessageListener = null;
let storageChangeListener = null;
let loadContentModule = null;
let pageChange = null;
const chromeApi = {
  runtime: {
    onMessage: {
      addListener: vi.fn((fn) => {
        messageListener = fn;
      }),
    },
    sendMessage: vi.fn(),
    getURL: vi.fn((p) => 'about:blank#' + p),
  },
  storage: {
    local: {
      get: vi.fn((_key, cb) => cb({})),
    },
    onChanged: {
      addListener: vi.fn((fn) => {
        storageChangeListener = fn;
      }),
      removeListener: vi.fn((fn) => {
        if (storageChangeListener === fn) storageChangeListener = null;
      }),
    },
  },
};

function installContentGlobals() {
  vi.stubGlobal('__pagetollmLoadContentModule', loadContentModule);
  vi.stubGlobal('chrome', chromeApi);
  vi.stubGlobal('alert', vi.fn());
}

vi.mock('./pageNavigation.js', () => ({ observePageNavigation: vi.fn() }));

function toolbarRoot() {
  return window.__pagetollmTestSelectionToolbarRoot;
}

function toolbarQuery(selector) {
  return toolbarRoot()?.querySelector(selector) ?? null;
}

function toolbarQueryAll(selector) {
  return toolbarRoot()?.querySelectorAll(selector) ?? [];
}

async function click(element) {
  await act(async () => element.click());
}

async function startSelection() {
  await act(async () => messageListener({ action: 'startSelection' }, {}, vi.fn()));
  const pickButton = toolbarQuery('#pagetollm-pick-btn');
  expect(pickButton).not.toBeNull();
  return pickButton;
}

function addElement(tagName, id, textContent = '') {
  const element = document.createElement(tagName);
  element.id = id;
  element.textContent = textContent;
  document.body.appendChild(element);
  return element;
}

async function pick(pickButton, element) {
  await click(pickButton);
  await click(element);
}

async function dispatchDragEvent(index, type) {
  await act(async () => {
    toolbarQueryAll('.pagetollm-block-item')[index].dispatchEvent(
      new CustomEvent(type, { bubbles: true, cancelable: type === 'dragover' || type === 'drop' }),
    );
  });
}

async function dragBlock(fromIndex, toIndex) {
  await dispatchDragEvent(fromIndex, 'dragstart');
  await dispatchDragEvent(toIndex, 'dragover');
  await dispatchDragEvent(toIndex, 'drop');
  await dispatchDragEvent(toIndex, 'dragend');
}

async function cancelSelection() {
  const cancelButton = toolbarQuery('#pagetollm-cancel-btn');
  if (cancelButton) await click(cancelButton);
}

beforeAll(async () => {
  const { observePageNavigation } = await import('./pageNavigation.js');
  observePageNavigation.mockImplementation(({ onPageChange }) => {
    pageChange = onPageChange;
    return vi.fn();
  });
  const [selection, inPageRail, youTubeRail, recordFrame, pageText] = await Promise.all([
    import('./lazy/selectionSurface.js'),
    import('./lazy/inPageRailSurface.js'),
    import('./lazy/youTubeRailSurface.js'),
    import('./lazy/recordFrameSurface.js'),
    import('./lazy/pageTextSurface.js'),
  ]);
  const lazyModules = {
    'content-selection.js': selection,
    'content-in-page-rail.js': inPageRail,
    'content-youtube-rail.js': youTubeRail,
    'content-record-frame.js': recordFrame,
    'content-page-text.js': pageText,
  };
  loadContentModule = vi.fn((path) => {
    const module = lazyModules[path];
    if (module) return module;
    throw new Error(`Unexpected content module: ${path}`);
  });
  installContentGlobals();

  const originalAddEventListener = window.addEventListener;
  vi.spyOn(window, 'addEventListener').mockImplementation((event, fn, ...args) => {
    if (event === 'message') {
      postMessageListener = fn;
    }
    return originalAddEventListener(event, fn, ...args);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(() => {
  // `unstubGlobals` removes these globals after every test; reinstall the same
  // API object so registered listeners stay observable across cases.
  installContentGlobals();
});

describe('content script main.jsx', () => {
  beforeAll(async () => {
    installContentGlobals();
    await import('./main.jsx');
  });

  afterEach(() => {
    document.getElementById('pagetollm-canvas-iframe')?.remove();
    document.getElementById('pagetollm-in-page-rail')?.remove();
    chromeApi.runtime.sendMessage.mockReset();
    chromeApi.storage.local.get.mockReset().mockImplementation((_key, cb) => cb({}));
    chromeApi.storage.onChanged.addListener.mockClear();
    chromeApi.storage.onChanged.removeListener.mockClear();
  });

  it('registers chrome runtime onMessage listener and window message listener', () => {
    expect(chrome.runtime.onMessage.addListener).toHaveBeenCalled();
    expect(messageListener).not.toBeNull();
    expect(postMessageListener).not.toBeNull();
    expect(chrome.storage.onChanged.addListener).not.toHaveBeenCalled();
    expect(loadContentModule).not.toHaveBeenCalled();
  });

  it('listens for preference storage changes only while content UI is mounted', async () => {
    const sendResponse = vi.fn();
    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, sendResponse);
      await Promise.resolve();
    });

    const toolbar = document.getElementById('pagetollm-selection-toolbar');
    expect(toolbar).not.toBeNull();
    expect(chrome.storage.onChanged.addListener).toHaveBeenCalledTimes(1);
    expect(storageChangeListener).not.toBeNull();

    storageChangeListener({ 'pagetollm:rec:test:meta': { newValue: { status: 'done' } } }, 'local');
    expect(toolbar.hasAttribute('data-theme')).toBe(false);

    storageChangeListener({ 'pagetollm-theme': { newValue: 'dark' } }, 'local');
    expect(toolbar.getAttribute('data-theme')).toBe('dark');

    storageChangeListener({ 'pagetollm-theme': { newValue: 'light' } }, 'local');
    expect(toolbar.getAttribute('data-theme')).toBe('light');

    const cancelBtn = toolbarQuery('#pagetollm-cancel-btn');
    await act(async () => {
      cancelBtn.click();
    });

    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
    expect(chrome.storage.onChanged.removeListener).toHaveBeenCalledTimes(1);
    expect(storageChangeListener).toBeNull();

    chrome.storage.local.get.mockImplementation((key, cb) => {
      if (key === 'pagetollm-theme') cb({ 'pagetollm-theme': 'dark' });
      else cb({});
    });

    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, vi.fn());
      await Promise.resolve();
    });

    const remountedToolbar = document.getElementById('pagetollm-selection-toolbar');
    expect(remountedToolbar.getAttribute('data-theme')).toBe('dark');
    expect(chrome.storage.onChanged.addListener).toHaveBeenCalledTimes(2);

    await act(async () => {
      toolbarQuery('#pagetollm-cancel-btn').click();
    });
    chrome.storage.local.get.mockImplementation((_key, cb) => cb({}));
  });

  it('handles startSelection message', async () => {
    const sendResponse = vi.fn();
    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, sendResponse);
    });
    expect(sendResponse).toHaveBeenCalledWith({ status: 'ready' });

    const toolbar = document.getElementById('pagetollm-selection-toolbar');
    expect(toolbar).not.toBeNull();
    expect(toolbar.shadowRoot).toBeNull();
    expect(toolbarQuery('#pagetollm-pick-btn')).not.toBeNull();
  });

  it('captures page text for project chat without opening any surface', async () => {
    const article = document.createElement('article');
    article.textContent = 'Project chat reads this paragraph of page text.';
    document.body.appendChild(article);
    const sendResponse = vi.fn();
    try {
      await act(async () => {
        expect(messageListener({ action: 'capturePageText' }, {}, sendResponse)).toBe(true);
      });
      await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled());
      const [response] = sendResponse.mock.calls[0];
      expect(response.status).toBe('ok');
      expect(response.text).toContain('Project chat reads this paragraph of page text.');
      expect(chromeApi.runtime.sendMessage).not.toHaveBeenCalled();
      expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
    } finally {
      article.remove();
    }
  });

  it('handles openRecordView with missing key', async () => {
    const sendResponse = vi.fn();
    messageListener({ action: 'openRecordView' }, {}, sendResponse);
    expect(sendResponse).toHaveBeenCalledWith({ status: 'error', error: 'missing key' });
  });

  it('handles openRecordView canvas mode', async () => {
    const sendResponse = vi.fn();
    const result = messageListener(
      { action: 'openRecordView', key: 'test-key', mode: 'canvas' },
      {},
      sendResponse,
    );
    expect(result).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledWith({ status: 'ok' });
    const iframe = document.getElementById('pagetollm-canvas-iframe');
    expect(iframe).not.toBeNull();
    expect(iframe.src).toContain('test-key');
  });

  it('handles openRecordView hierarchy mode', async () => {
    const sendResponse = vi.fn();
    const result = messageListener(
      { action: 'openRecordView', key: 'hierarchy key', mode: 'hierarchy' },
      {},
      sendResponse,
    );
    expect(result).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledWith({ status: 'ok' });
    const iframe = document.getElementById('pagetollm-canvas-iframe');
    expect(iframe).not.toBeNull();
    expect(iframe.src).toContain('hierarchy%20key');
    expect(iframe.src).toContain('view=hierarchy');
  });

  it('handles openRecordView tree mode', async () => {
    const sendResponse = vi.fn();
    messageListener({ action: 'openRecordView', key: 'tree-key', mode: 'tree' }, {}, sendResponse);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledWith({ status: 'ok' });
    const iframe = document.getElementById('pagetollm-canvas-iframe');
    expect(iframe.src).toContain('tree-key');
    expect(iframe.src).toContain('view=tree');
  });

  it('keeps selection, rail, and record-frame surfaces mutually exclusive', async () => {
    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, vi.fn());
    });
    expect(document.getElementById('pagetollm-selection-toolbar')).not.toBeNull();

    messageListener({ action: 'openRecordView', key: 'exclusive', mode: 'canvas' }, {}, vi.fn());
    await Promise.resolve();
    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
    expect(document.getElementById('pagetollm-canvas-iframe')).not.toBeNull();

    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, vi.fn());
    });
    expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
    expect(document.getElementById('pagetollm-selection-toolbar')).not.toBeNull();

    await act(async () => toolbarQuery('#pagetollm-cancel-btn').click());
  });

  it('handles postMessage close events', async () => {
    messageListener({ action: 'openRecordView', key: 'test-key', mode: 'canvas' }, {}, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const iframe = document.getElementById('pagetollm-canvas-iframe');
    expect(iframe).not.toBeNull();

    postMessageListener({
      data: { type: 'pagetollm-close' },
      source: iframe.contentWindow,
      origin: new URL(chrome.runtime.getURL('')).origin,
    });

    expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
  });

  it('closes the active surface after an SPA page change', async () => {
    messageListener({ action: 'openRecordView', key: 'spa-key', mode: 'canvas' }, {}, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.getElementById('pagetollm-canvas-iframe')).not.toBeNull();

    pageChange();

    expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
  });

  it('keeps a selection with live picks across an SPA page change and on a repeated start', async () => {
    const pickBtn = await startSelection();
    const block = addElement('div', 'kept-pick');
    await pick(pickBtn, block);
    expect(toolbarQueryAll('.pagetollm-block-item')).toHaveLength(1);

    pageChange();
    expect(document.getElementById('pagetollm-selection-toolbar')).not.toBeNull();

    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, vi.fn());
    });
    expect(toolbarQueryAll('.pagetollm-block-item')).toHaveLength(1);

    block.remove();
    pageChange();
    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
  });

  it('closes an empty selection on an SPA page change', async () => {
    await startSelection();

    pageChange();

    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
  });

  it('ignores forged iframe commands from the host page', async () => {
    messageListener({ action: 'openRecordView', key: 'test-key', mode: 'canvas' }, {}, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const iframe = document.getElementById('pagetollm-canvas-iframe');
    postMessageListener({
      data: { type: 'pagetollm-close' },
      source: window,
      origin: new URL(chrome.runtime.getURL('')).origin,
    });

    expect(document.getElementById('pagetollm-canvas-iframe')).toBe(iframe);
  });

  it('ignores forged iframe commands from a non-extension origin', async () => {
    messageListener({ action: 'openRecordView', key: 'test-key', mode: 'hierarchy' }, {}, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const iframe = document.getElementById('pagetollm-canvas-iframe');
    postMessageListener({
      data: {
        type: 'pagetollm-scroll-to-topic-sentences',
        key: 'forged-key',
        sentenceNumbers: [0],
        level: 0,
        topicPath: 'Forged',
      },
      source: iframe.contentWindow,
      origin: 'https://attacker.example',
    });

    expect(document.getElementById('pagetollm-canvas-iframe')).toBe(iframe);
    expect(document.getElementById('pagetollm-in-page-rail')).toBeNull();
  });

  it('routes a trusted topic-sentence command into the in-page rail', async () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    const railErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('requestAnimationFrame', (callback) => {
      callback(0);
      return 1;
    });
    const article = document.createElement('div');
    article.id = 'trusted-article';
    article.textContent = 'Alpha sentence. Beta sentence.';
    document.body.appendChild(article);
    chrome.runtime.sendMessage.mockImplementationOnce((_message, callback) =>
      callback({
        ok: true,
        record: {
          key: 'trusted-key',
          status: 'done',
          selectors: ['#trusted-article'],
          sentences: ['Alpha sentence.', 'Beta sentence.'],
          topics: [{ name: 'Parent > Child', sentences: [1, 2] }],
          topic_summary_index: {
            'Parent > Child': {
              level: 1,
              runs: [{ sentences: [1, 2], text: 'Summary text' }],
              source_sentences: [1, 2],
            },
          },
        },
      }),
    );

    messageListener({ action: 'openRecordView', key: 'trusted-key', mode: 'canvas' }, {}, vi.fn());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const iframe = document.getElementById('pagetollm-canvas-iframe');

    await act(async () => {
      postMessageListener({
        data: {
          type: 'pagetollm-scroll-to-topic-sentences',
          key: 'trusted-key',
          sentenceNumbers: [1],
          level: 1,
          topicPath: 'Parent > Child',
        },
        source: iframe.contentWindow,
        origin: new URL(chrome.runtime.getURL('')).origin,
      });
      await Promise.resolve();
    });

    expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
    const rail = document.getElementById('pagetollm-in-page-rail');
    expect(rail).not.toBeNull();
    expect(rail.dataset.mode).toBe('topics');
    expect(rail.querySelector('[data-level="1"]').className).toContain('active');
    expect(railErrorSpy).not.toHaveBeenCalled();
    article.remove();
    railErrorSpy.mockRestore();
    vi.stubGlobal('requestAnimationFrame', originalRequestAnimationFrame);
  });

  it('resets block numbers and counter properly on removal', async () => {
    const pickBtn = await startSelection();
    const dummy1 = addElement('div', 'dummy-1');
    await pick(pickBtn, dummy1);

    let listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(1);
    expect(listItems[0].textContent).toContain('Block 1');

    await click(listItems[0].querySelector('.pagetollm-remove-btn'));

    listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(0);

    const dummy2 = addElement('div', 'dummy-2');
    await pick(pickBtn, dummy2);

    listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(1);
    expect(listItems[0].textContent).toContain('Block 1');

    dummy1.remove();
    dummy2.remove();
    await cancelSelection();
  });

  it('steps a picked block up to its parent', async () => {
    const pickBtn = await startSelection();
    const parent = addElement('article', 'step-parent');
    const child = document.createElement('p');
    child.id = 'step-child';
    child.textContent = 'Child text.';
    parent.appendChild(child);
    await pick(pickBtn, child);

    const listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(1);
    const stepUpBtn = listItems[0].querySelector('.pagetollm-stepup-btn');
    expect(stepUpBtn.disabled).toBe(false);

    await click(stepUpBtn);
    expect(child.classList.contains('pagetollm-selected')).toBe(false);
    expect(parent.classList.contains('pagetollm-selected')).toBe(true);

    await cancelSelection();
    parent.remove();
  });

  it('supports drag reordering of picked blocks', async () => {
    const pickBtn = await startSelection();
    const parent = addElement('article', 'step-parent');
    const child = document.createElement('p');
    child.id = 'step-child';
    child.textContent = 'Child text.';
    parent.appendChild(child);
    const sibling = addElement('section', 'drag-sibling', 'Sibling text.');
    await pick(pickBtn, child);
    await pick(pickBtn, sibling);

    expect(toolbarQueryAll('.pagetollm-block-item')).toHaveLength(2);

    await dispatchDragEvent(0, 'dragstart');
    expect(toolbarQueryAll('.pagetollm-block-item')[0].className).toContain('pagetollm-dragging');

    await dispatchDragEvent(1, 'dragover');
    expect(toolbarQueryAll('.pagetollm-block-item')[1].className).toContain('pagetollm-drag-over');
    await dispatchDragEvent(1, 'drop');
    await dispatchDragEvent(1, 'dragend');
    expect(toolbarQueryAll('.pagetollm-block-item')).toHaveLength(2);

    await cancelSelection();
    parent.remove();
    sibling.remove();
  });

  it('submits the picked blocks after step-up and drag reordering', async () => {
    chrome.runtime.sendMessage.mockImplementationOnce((_message, callback) =>
      callback({ ok: true, key: 'step-submit-key' }),
    );

    const pickBtn = await startSelection();
    const parent = addElement('article', 'step-parent');
    const child = document.createElement('p');
    child.id = 'step-child';
    child.textContent = 'Child text.';
    parent.appendChild(child);
    const sibling = addElement('section', 'drag-sibling', 'Sibling text.');
    await pick(pickBtn, child);

    let listItems = toolbarQueryAll('.pagetollm-block-item');
    const stepUpBtn = listItems[0].querySelector('.pagetollm-stepup-btn');

    await click(stepUpBtn);
    await pick(pickBtn, sibling);

    listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(2);

    await dragBlock(0, 1);

    const submitBtn = toolbarQuery('#pagetollm-submit-btn');
    await act(async () => {
      submitBtn.click();
      await vi.waitFor(() => {
        expect(chrome.runtime.sendMessage).toHaveBeenCalled();
      });
    });
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'submit',
        selectors: ['section#drag-sibling', 'article#step-parent'],
      }),
      expect.any(Function),
    );
    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
    parent.remove();
    sibling.remove();
  });

  it('submits only the parent selector when stepping a child up into an already picked parent', async () => {
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message?.type === 'submit') callback({ ok: true, key: 'dedup-submit-key' });
      else if (typeof callback === 'function') callback({ ok: false });
    });

    const pickBtn = await startSelection();
    const parent = addElement('article', 'dedup-parent', 'Parent text. ');
    const child = document.createElement('p');
    child.id = 'dedup-child';
    child.textContent = 'Child text.';
    parent.appendChild(child);
    await pick(pickBtn, parent);
    await pick(pickBtn, child);

    let listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(2);

    const stepUpBtn = listItems[1].querySelector('.pagetollm-stepup-btn');
    await click(stepUpBtn);

    listItems = toolbarQueryAll('.pagetollm-block-item');
    expect(listItems).toHaveLength(1);
    expect(listItems[0].textContent).toContain('1. Parent text');

    const submitBtn = toolbarQuery('#pagetollm-submit-btn');
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'submit',
        selectors: ['article#dedup-parent'],
      }),
      expect.any(Function),
    );
    expect(chrome.runtime.sendMessage.mock.calls.at(-1)[0].selectors).toHaveLength(1);
    expect(child.classList.contains('pagetollm-selected')).toBe(false);
    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
    parent.remove();
  });

  it('submits selected blocks without immediately opening the canvas', async () => {
    chrome.runtime.sendMessage.mockImplementation((message, callback) => {
      if (message?.type === 'submit') callback({ ok: true, key: 'submitted-key' });
      else if (typeof callback === 'function') callback({ ok: false });
    });

    const sendResponse = vi.fn();
    await act(async () => {
      messageListener({ action: 'startSelection' }, {}, sendResponse);
    });

    const pickBtn = toolbarQuery('#pagetollm-pick-btn');
    await act(async () => {
      pickBtn.click();
    });

    const block = document.createElement('section');
    block.id = 'submit-block';
    block.textContent = 'Submitted block text.';
    document.body.appendChild(block);

    await act(async () => {
      block.click();
    });

    const submitBtn = toolbarQuery('#pagetollm-submit-btn');
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Allow the surface's async module load to settle before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'submit',
        html: expect.stringContaining('Submitted block text.'),
        selectors: ['section#submit-block'],
      }),
      expect.any(Function),
    );
    expect(document.getElementById('pagetollm-canvas-iframe')).toBeNull();
    expect(document.getElementById('pagetollm-selection-toolbar')).toBeNull();
    expect(block.classList.contains('pagetollm-selected')).toBe(false);

    block.remove();
  });

  it('aborts a pending in-page rail when another surface opens', async () => {
    let resolveMessage = null;
    chrome.runtime.sendMessage.mockImplementation((msg, cb) => {
      if (msg.type === 'getRecordView' && msg.key === 'delay-key') {
        resolveMessage = () =>
          cb({
            ok: true,
            record: {
              key: 'delay-key',
              status: 'done',
              selectors: ['body'],
              topics: [],
            },
          });
      } else {
        cb({ ok: false });
      }
    });

    const sendResponse = vi.fn();
    messageListener(
      { action: 'openRecordView', key: 'delay-key', mode: 'topics' },
      {},
      sendResponse,
    );

    // The surface loads asynchronously; poll until getRecord is observed.
    for (let i = 0; i < 10 && !resolveMessage; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    }

    expect(document.getElementById('pagetollm-in-page-rail')).toBeNull();

    messageListener({ action: 'openRecordView', key: 'canvas-key', mode: 'canvas' }, {}, vi.fn());

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.getElementById('pagetollm-canvas-iframe')).not.toBeNull();

    expect(resolveMessage).not.toBeNull();
    await act(async () => {
      resolveMessage();
    });

    expect(document.getElementById('pagetollm-in-page-rail')).toBeNull();

    const iframe = document.getElementById('pagetollm-canvas-iframe');
    if (iframe) iframe.remove();
  });

  it('replaces an existing summaries rail when popup opens topics view', async () => {
    const host = document.createElement('main');
    host.id = 'rail-switch-host';
    host.textContent = 'Alpha sentence. Beta sentence.';
    document.body.appendChild(host);

    chrome.runtime.sendMessage.mockImplementation((msg, cb) => {
      if (msg.type === 'getRecordView' && msg.key === 'switch-key') {
        cb({
          ok: true,
          record: {
            key: 'switch-key',
            status: 'done',
            selectors: ['#rail-switch-host'],
            sentences: ['Alpha sentence.', 'Beta sentence.'],
            topics: [{ name: 'Topic A', sentences: [1, 2] }],
            topic_summary_index: {
              'Topic A': {
                level: 0,
                runs: [{ sentences: [1, 2], text: 'Summary A' }],
                source_sentences: [1, 2],
              },
            },
          },
        });
        return;
      }
      cb({ ok: false });
    });

    await act(async () => {
      messageListener(
        { action: 'openRecordView', key: 'switch-key', mode: 'summaries' },
        {},
        vi.fn(),
      );
      await Promise.resolve();
    });

    let rails = document.querySelectorAll('#pagetollm-in-page-rail');
    expect(rails).toHaveLength(1);
    expect(rails[0].dataset.mode).toBe('summaries');

    await act(async () => {
      messageListener({ action: 'openRecordView', key: 'switch-key', mode: 'topics' }, {}, vi.fn());
      await Promise.resolve();
    });

    rails = document.querySelectorAll('#pagetollm-in-page-rail');
    expect(rails).toHaveLength(1);
    expect(rails[0].dataset.mode).toBe('topics');
    expect(document.querySelector('.pagetollm-summary-active-card')).toBeNull();

    messageListener(
      { action: 'openRecordView', key: 'cleanup-canvas', mode: 'canvas' },
      {},
      vi.fn(),
    );
    document.getElementById('pagetollm-canvas-iframe')?.remove();
    host.remove();
  });

  it('opens the requested mode in a YouTube rail', async () => {
    const video = document.createElement('video');
    video.className = 'html5-main-video';
    let videoTime = 0;
    Object.defineProperty(video, 'currentTime', {
      get: () => videoTime,
      set: (next) => {
        videoTime = next;
      },
      configurable: true,
    });
    video.play = vi.fn(() => Promise.resolve());
    document.body.appendChild(video);

    chrome.runtime.sendMessage.mockImplementation((msg, cb) => {
      if (msg.type === 'getRecordView' && msg.key === 'youtube-key') {
        cb({
          ok: true,
          record: {
            key: 'youtube-key',
            status: 'done',
            sourceUrl: 'https://www.youtube.com/watch?v=abc123',
            sentences: ['0:00 0 seconds Intro starts.', '0:30 30 seconds Middle starts.'],
            topics: [
              { name: 'Intro', sentences: [1] },
              { name: 'Middle', sentences: [2] },
            ],
            topic_summary_index: {
              Intro: {
                level: 0,
                runs: [{ sentences: [1], text: 'Intro summary' }],
                source_sentences: [1],
              },
              Middle: {
                level: 0,
                runs: [],
                source_sentences: [2],
              },
            },
          },
        });
        return;
      }
      cb({ ok: false });
    });

    const sendResponse = vi.fn();
    await act(async () => {
      messageListener(
        { action: 'openRecordView', key: 'youtube-key', mode: 'summaries', rail: 'youtube' },
        {},
        sendResponse,
      );
      await Promise.resolve();
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sendResponse).toHaveBeenCalledWith({ status: 'ok' });
    const rail = document.getElementById('pagetollm-in-page-rail');
    expect(rail).not.toBeNull();
    expect(rail.dataset.youtube).toBe('true');
    expect(rail.dataset.mode).toBe('summaries');

    let cards = rail.querySelectorAll('.pagetollm-yt-rail-card');
    expect(cards).toHaveLength(1);
    expect(rail.textContent).toContain('Intro summary');
    // Topics without a generated summary are omitted from summaries mode.
    expect(rail.textContent).not.toContain('Middle');
    await selectRailMode(rail, 'topics');
    expect(rail.dataset.mode).toBe('topics');
    cards = rail.querySelectorAll('.pagetollm-yt-rail-card');
    expect(cards).toHaveLength(2);
    expect(rail.textContent).toContain('Middle');
    expect(rail.textContent).not.toContain('Intro summary');

    messageListener(
      { action: 'openRecordView', key: 'cleanup-canvas', mode: 'canvas' },
      {},
      vi.fn(),
    );
    document.getElementById('pagetollm-canvas-iframe')?.remove();
    video.remove();
  });
});

it('keeps the reader canvas open and explains why topic navigation is unavailable', async () => {
  const { startContentHost } = await import('./contentHost.js');
  const reason = 'The PDF is still loading.';
  const host = startContentHost({ getUnavailableReason: () => reason });
  await host.openRecordView('wait-key', 'canvas');
  const iframe = document.getElementById('pagetollm-canvas-iframe');
  window.dispatchEvent(
    new MessageEvent('message', {
      data: { type: 'pagetollm-scroll-to-topic-sentences', key: 'wait-key' },
      source: iframe.contentWindow,
      origin: new URL(chrome.runtime.getURL('')).origin,
    }),
  );
  expect(globalThis.alert).toHaveBeenCalledWith(reason);
  expect(document.getElementById('pagetollm-canvas-iframe')).toBe(iframe);
  iframe.remove();
});
