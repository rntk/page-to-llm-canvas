// @vitest-environment happy-dom
import React, { act } from 'react';
import { completeResplitDialog, resplitDialogRoot } from '../../test/resplitDialog.mjs';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  record: null,
  error: null,
  isDeleted: false,
  vm: {},
  vmInput: null,
  canvasWrapElement: null,
  childProps: {},
  onVisualScaleChange: null,
  sentenceMetrics: new Map(),
  useRealTopicSelection: false,
  // Gate for the opening overlay; tests flip it to inspect the covered state.
  hasSettledLayout: true,
}));

const mocks = vi.hoisted(() => ({
  setTransformNow: vi.fn(),
  navigateCanvas: vi.fn(),
  zoomToTarget: vi.fn(),
  flashFocus: vi.fn(),
  handlePointerDown: vi.fn(),
  canvasFocus: vi.fn(),
  captureAnchor: vi.fn(),
  skipNextAlignment: vi.fn(),
  refreshSentenceRanges: vi.fn(() => ({ wordEntries: [], sentenceRanges: new Map() })),
  buildSentenceDomRange: vi.fn(),
  toggleTopic: vi.fn(),
  clearSelection: vi.fn(),
  selectTopic: vi.fn(),
  setSelectedLevel: vi.fn(),
  zoomToTopic: vi.fn(),
  panToTopic: vi.fn(),
  handleNavigate: vi.fn(),
  handleShowSourceSentences: vi.fn(),
}));

vi.mock('../shared/hooks/useRecord.js', () => ({
  useRecord: () => ({ record: state.record, error: state.error, isDeleted: state.isDeleted }),
}));

vi.mock('../domain/topicCards.js', () => ({
  COLUMN_GAP: 10,
  RAIL_PADDING: 10,
  buildTopicCards: vi.fn(() => [{ key: 'Topic#0', path: 'Topic', levelIndex: 0, height: 20 }]),
  patchTopicCardsFromSummaryMetrics: vi.fn((cards) => cards),
  getTopicTitleFontSize: vi.fn(() => 12),
  getZoomAdjustedTitleFontSize: vi.fn(() => 12),
  getZoomAdjustedCardWidth: vi.fn(() => 100),
  getZoomAdjustedSummaryCardWidth: vi.fn(() => 220),
}));

function captureComponent(name) {
  return (props) => {
    state.childProps[name] = props;
    return null;
  };
}

vi.mock('./components/CanvasTopicHierarchyRail.jsx', () => ({
  default: captureComponent('rail'),
}));
vi.mock('./components/CanvasSummaryView.jsx', () => ({
  default: captureComponent('summary'),
}));
vi.mock('./components/CanvasToolbar.jsx', () => ({
  default: captureComponent('controls'),
}));
vi.mock('./components/ArticleHtml.jsx', () => ({ default: captureComponent('article') }));
vi.mock('../chat/ArticleChat.jsx', () => ({ default: captureComponent('chat') }));

vi.mock('../utils/canvasMath.js', () => ({
  clampScale: (value) => Math.max(0.1, Math.min(4, value)),
}));
// The real hook memoizes `viewport`; keep one object across renders too, since App
// uses it as an effect dependency.
const viewportMock = vi.hoisted(() => {
  const live = { scale: 1, translate: { x: 3, y: 4 }, userMoved: false };
  return {
    // Read through to `state` so tests can swap the wrap element per case.
    getWrapElement: () => state.canvasWrapElement,
    live,
    readTransform: () => ({ scale: live.scale, translate: { ...live.translate } }),
    readScale: () => live.scale,
    hasUserMoved: () => live.userMoved,
    markUserMoved: () => {
      live.userMoved = true;
    },
    restoreView: vi.fn(),
    setTransformNow: mocks.setTransformNow,
    zoomAtPoint: vi.fn(),
    zoomToTarget: mocks.zoomToTarget,
  };
});

vi.mock('./hooks/useCanvasTransform.js', () => ({
  useCanvasTransform: (options) => {
    state.onVisualScaleChange = options.onVisualScaleChange;
    return {
      scale: 1,
      isCanvasDragging: false,
      isFocusingHighlight: false,
      isCardZoomSmoothing: false,
      isZoomingToTarget: false,
      canvasWrapRef: { current: null },
      canvasViewportRef: { current: null },
      handlePointerDown: mocks.handlePointerDown,
      navigateCanvas: mocks.navigateCanvas,
      flashFocus: mocks.flashFocus,
      viewport: viewportMock,
    };
  },
}));
vi.mock('./hooks/useCanvasAlignment.js', () => ({
  useCanvasAlignment: () => ({
    captureAnchor: mocks.captureAnchor,
    skipNextAlignment: mocks.skipNextAlignment,
  }),
}));
vi.mock('./hooks/useSentenceMetrics.js', () => ({
  useSentenceMetrics: () => ({
    sentenceMetrics: state.sentenceMetrics,
    summaryMetricsState: new Map(),
    refreshSentenceRanges: mocks.refreshSentenceRanges,
    hasSettledLayout: state.hasSettledLayout,
  }),
}));
vi.mock('./hooks/useSentenceHighlights.js', () => ({
  useSentenceHighlights: vi.fn(),
  useChatHighlights: vi.fn(),
}));
// Stubbed: App only reads the settled flag (opening overlay gate), so report finished.
vi.mock('./hooks/useInitialView.js', () => ({
  useInitialView: vi.fn(() => ({ isSettled: true })),
}));
vi.mock('./hooks/useCanvasRecordViewModel.js', () => ({
  useCanvasRecordViewModel: (input) => {
    state.vmInput = input;
    return state.vm;
  },
}));
vi.mock('./hooks/useCanvasTopicNavigation.js', () => ({
  useCanvasTopicNavigation: () => ({
    zoomToTopic: mocks.zoomToTopic,
    panToTopic: mocks.panToTopic,
    handleNavigate: mocks.handleNavigate,
    handleShowSourceSentences: mocks.handleShowSourceSentences,
  }),
}));
vi.mock('./hooks/useTopicSelection.js', async (importOriginal) => {
  const { useTopicSelection } = await importOriginal();
  return {
    useTopicSelection: () => {
      const selection = useTopicSelection();
      if (state.useRealTopicSelection) return selection;
      return {
        ...selection,
        selectedTarget: { path: 'Topic', cardKey: 'Topic#0' },
        activeTarget: { path: 'Topic', cardKey: 'Topic#0' },
        setSelectedLevel: mocks.setSelectedLevel,
        toggleTopic: mocks.toggleTopic,
        selectTopic: mocks.selectTopic,
        clearSelection: mocks.clearSelection,
      };
    },
  };
});
vi.mock('../highlights/sentenceHighlight.js', () => ({
  buildSentenceDomRange: mocks.buildSentenceDomRange,
}));

import App from './App.jsx';
import { useChatHighlights } from './hooks/useSentenceHighlights.js';

const doneView = {
  topics: [{ label: ['Topic'], ranges: [{ start: 0, end: 0 }] }],
  topicSentenceIndex: new Map(),
  sentences: ['Sentence one.'],
  articleHtml: '<p>Sentence one.</p>',
  maxLevel: 1,
  allSummaryCards: [{ key: 'Topic#0', path: 'Topic', startSentence: 1, text: 'Summary' }],
  summaryCards: [{ key: 'Topic#0', path: 'Topic', startSentence: 1 }],
  summariesDisabled: false,
  showSummaryMode: false,
};

async function renderApp(initialKey = 'record-1', props = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<App initialKey={initialKey} {...props} />));
  return { container, root };
}

describe('App composition behavior', () => {
  it('offers Resplit for topics at the maximum hierarchy depth', async () => {
    const { root } = await renderApp();
    const resplit = state.childProps.rail.topicActions.find((action) => action.id === 'resplit');
    const toChat = state.childProps.rail.topicActions.find((action) => action.id === 'to-chat');

    expect(resplit.title({ path: 'A > B > C > D > E' })).toMatch(/name and subtopics may change/i);
    expect(toChat.label).toBe('To chat');
    expect(toChat.wholeTopic).toBe(true);
    act(() => toChat.onSelect({ path: 'Topic', startSentence: 1, endSentence: 3 }));
    expect(state.childProps.chat.scopeRequest.paths).toEqual(['Topic']);

    await act(async () => root.unmount());
  });

  it('covers the canvas with the opening overlay without unmounting anything', async () => {
    // The gate must be purely visual: unmounting or display:none-ing the article
    // would starve the getClientRects measurement the overlay waits on.
    state.hasSettledLayout = false;
    const { container, root } = await renderApp();
    const overlay = container.querySelector('.canvas-startup');
    expect(overlay).toBeTruthy();
    expect(overlay.className).not.toContain('is-leaving');
    expect(container.querySelector('.canvas-viewport')).toBeTruthy();
    expect(state.childProps.article).toBeTruthy();
    expect(state.childProps.rail).toBeTruthy();
    await act(async () => root.unmount());
    container.remove();
  });

  it('reveals the canvas once measurement and the opening view have settled', async () => {
    const { container, root } = await renderApp();
    // Revealed on mount: the overlay remains only to fade out, and the rail plays its entrance.
    const overlay = container.querySelector('.canvas-startup');
    expect(overlay.className).toContain('is-leaving');
    expect(state.childProps.rail.isEntering).toBe(true);
    await act(async () => root.unmount());
    container.remove();
  });

  it('applies live card sizing to the summary group while zooming', async () => {
    const { container, root } = await renderApp();
    const group = container.querySelector('.canvas-article-with-summaries');

    act(() => state.onVisualScaleChange(0.5));

    expect(group.classList.contains('is-live-zoomed-out')).toBe(true);
    expect(group.style.getPropertyValue('--topic-card-width')).toBe('100px');
    expect(group.style.getPropertyValue('--current-summary-width')).toBe('220px');
    expect(group.style.getPropertyValue('--canvas-topic-hierarchy-width')).toBe('120px');
    expect(group.style.getPropertyValue('--topic-card-level-0-right')).toBe('10px');
    expect(group.style.getPropertyValue('--current-summary-title-font-size')).not.toBe('');

    act(() => state.onVisualScaleChange(1));
    expect(group.classList.contains('is-live-zoomed-out')).toBe(false);
    await act(async () => root.unmount());
    container.remove();
  });

  beforeEach(() => {
    state.record = {
      key: 'record-1',
      status: 'done',
      pipelineRunId: 'run-1',
      sourceUrl: 'https://example.com',
    };
    state.error = null;
    state.isDeleted = false;
    state.vm = { ...doneView };
    state.vmInput = null;
    state.canvasWrapElement = { focus: mocks.canvasFocus, clientWidth: 800, clientHeight: 500 };
    state.childProps = {};
    state.onVisualScaleChange = null;
    state.sentenceMetrics = new Map();
    state.useRealTopicSelection = false;
    state.hasSettledLayout = true;
    // The shared viewport handle is stateful across tests; reset the members App writes to.
    Object.assign(viewportMock.live, { scale: 1, translate: { x: 3, y: 4 }, userMoved: false });
    viewportMock.restoreView.mockClear();
    viewportMock.zoomAtPoint.mockClear();
    vi.clearAllMocks();
    mocks.refreshSentenceRanges.mockReturnValue({ wordEntries: [], sentenceRanges: new Map() });
    mocks.buildSentenceDomRange.mockReturnValue(null);
    vi.stubGlobal('chrome', {
      runtime: {
        lastError: null,
        sendMessage: vi.fn((_message, callback) => callback({ ok: true })),
      },
    });
    vi.spyOn(window, 'focus').mockImplementation(() => {});
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['pending', 'summarizing', 'needs_attention', 'error', 'cancelled'])(
    'closes instead of mounting Canvas for a %s record',
    async (status) => {
      const onClose = vi.fn();
      state.record = { key: 'record-1', status };
      const { container, root } = await renderApp('record-1', { onClose });

      expect(container.childElementCount).toBe(0);
      expect(state.vmInput).toBeNull();
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledOnce();

      await act(async () => root.unmount());
    },
  );

  it('stays quiet while the first record fetch is still in flight', async () => {
    const onClose = vi.fn();
    state.record = null;

    const { container, root } = await renderApp('record-1', { onClose });

    expect(container.childElementCount).toBe(0);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('closes when the record cannot be loaded', async () => {
    const onClose = vi.fn();
    state.record = null;
    state.error = 'network unreachable';

    const { container, root } = await renderApp('record-1', { onClose });

    expect(container.childElementCount).toBe(0);
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it('closes the canvas when a manual resplit starts', async () => {
    const onClose = vi.fn();
    const recordSource = { resplitTopic: vi.fn(async () => ({ ok: true })) };
    const { container, root } = await renderApp('record-1', { onClose, recordSource });
    const resplit = state.childProps.rail.topicActions.find((action) => action.id === 'resplit');

    await act(async () => {
      const pending = resplit.onSelect({ path: 'Topic', startSentence: 1, endSentence: 1 });
      completeResplitDialog();
      await pending;
    });
    expect(recordSource.resplitTopic).toHaveBeenCalledWith('record-1', {
      path: 'Topic',
      startSentence: 1,
      endSentence: 1,
      splittingInstructions: '',
      summaryInstructions: '',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    state.record = { ...state.record, status: 'splitting', pipelineRunId: 'run-2' };
    await act(async () =>
      root.render(<App initialKey="record-1" onClose={onClose} recordSource={recordSource} />),
    );
    expect(container.querySelector('.pagetollm-modal-root')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  it('keeps the canvas open when the resplit request is stale or rejected', async () => {
    const onClose = vi.fn();
    const recordSource = {
      resplitTopic: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, stale: true })
        .mockResolvedValueOnce({ ok: false, error: 'nope' }),
    };
    const { root } = await renderApp('record-1', { onClose, recordSource });
    const resplit = state.childProps.rail.topicActions.find((action) => action.id === 'resplit');

    await act(async () => {
      const pending = resplit.onSelect({ path: 'Topic', startSentence: 1, endSentence: 1 });
      completeResplitDialog();
      await pending;
      const secondPending = resplit.onSelect({ path: 'Topic', startSentence: 1, endSentence: 1 });
      completeResplitDialog();
      await secondPending;
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it('asks before resplitting a card that already has subtopics', async () => {
    const onClose = vi.fn();
    const recordSource = { resplitTopic: vi.fn(async () => ({ ok: true })) };
    state.vm = {
      ...state.vm,
      topics: [
        { name: 'Topic', sentences: [1] },
        { name: 'Topic>Child', sentences: [2] },
      ],
    };
    const { root } = await renderApp('record-1', { onClose, recordSource });
    const resplit = state.childProps.rail.topicActions.find((action) => action.id === 'resplit');

    expect(resplit.title({ path: 'Topic', startSentence: 1, endSentence: 2 })).toMatch(
      /Replace this topic and its subtopics/,
    );
    await act(async () => {
      const pending = resplit.onSelect({ path: 'Topic', startSentence: 1, endSentence: 2 });
      const dialog = resplitDialogRoot();
      expect(dialog.querySelector('#resplit-description').textContent).toContain(
        'replaces its subtopics',
      );
      completeResplitDialog({ cancel: true });
      await expect(pending).resolves.toMatchObject({ dismissed: true });
    });
    expect(recordSource.resplitTopic).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });

  it('stays open when a refresh fails but the loaded record is still usable', async () => {
    const onClose = vi.fn();
    state.error = 'transient refetch failure';

    const { container, root } = await renderApp('record-1', { onClose });

    expect(container.childElementCount).toBeGreaterThan(0);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('closes the canvas when its record is deleted', async () => {
    const onClose = vi.fn();
    state.record = null;
    state.error = 'record deleted';
    state.isDeleted = true;

    const { container, root } = await renderApp('record-1', { onClose });

    expect(container.childElementCount).toBe(0);
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it('sends the deletion close only once when onClose changes identity', async () => {
    state.record = null;
    state.error = 'record not found';
    state.isDeleted = true;
    const firstOnClose = vi.fn();
    const secondOnClose = vi.fn();
    const { root } = await renderApp('record-1', { onClose: firstOnClose });

    await act(async () => root.render(<App initialKey="record-1" onClose={secondOnClose} />));

    expect(firstOnClose).toHaveBeenCalledOnce();
    expect(secondOnClose).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('wires the completed canvas controls and topic interactions', async () => {
    const onClose = vi.fn();
    const { container, root } = await renderApp('record-1', { onClose });
    expect(state.vmInput.showSummaryModeRaw).toBe(false);
    expect(state.childProps.controls.showSummaryMode).toBe(false);
    expect(state.childProps.controls.showTopicHierarchy).toBe(true);
    expect(state.childProps.controls.showChat).toBe(false);
    // ArticleChat stays mounted (via Activity) while hidden, so local state survives toggling.
    expect(state.childProps.chat).toBeDefined();
    expect(state.childProps.chat.recordKey).toBe('record-1');
    expect(mocks.canvasFocus).toHaveBeenCalledWith({ preventScroll: true });
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(state.childProps.article.html).toBe(doneView.articleHtml);
    expect(state.childProps.rail.currentTopicSummary).toEqual(
      expect.objectContaining({ text: 'Summary' }),
    );
    expect(state.childProps.controls.onClose).toBe(onClose);

    await act(async () => state.childProps.controls.onZoomIn());
    await act(async () => state.childProps.controls.onZoomOut());
    await act(async () => state.childProps.controls.onReset());
    expect(viewportMock.zoomAtPoint).toHaveBeenNthCalledWith(1, { x: 400, y: 250 }, 1.2);
    expect(viewportMock.zoomAtPoint).toHaveBeenNthCalledWith(2, { x: 400, y: 250 }, 1 / 1.2);
    expect(mocks.setTransformNow).toHaveBeenNthCalledWith(1, 1, { x: 40, y: 40 });

    await act(async () => state.childProps.controls.onToggleSummaryMode());
    expect(state.vmInput.showSummaryModeRaw).toBe(true);
    await act(async () => state.childProps.controls.onToggleTopicHierarchy());
    expect(state.childProps.controls.showTopicHierarchy).toBe(false);
    await act(async () => state.childProps.controls.onLevelChange(0));
    await act(async () => state.childProps.controls.onLevelChange(1));
    expect(mocks.captureAnchor).toHaveBeenCalledWith(true);
    expect(mocks.captureAnchor).toHaveBeenCalledWith(false);
    expect(mocks.setSelectedLevel).toHaveBeenCalledWith(1);

    state.childProps.rail.onTopicClick({ path: 'Topic', cardKey: 'Topic#0' }, { key: 'Topic#0' });
    expect(mocks.toggleTopic).toHaveBeenCalledWith({ path: 'Topic', cardKey: 'Topic#0' });
    expect(mocks.zoomToTopic).toHaveBeenCalled();

    const focusCallsBeforeMouseDown = mocks.canvasFocus.mock.calls.length;
    container
      .querySelector('.canvas-area')
      .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(mocks.canvasFocus).toHaveBeenCalledTimes(focusCallsBeforeMouseDown + 1);
    expect(mocks.canvasFocus).toHaveBeenLastCalledWith({ preventScroll: true });
    expect(mocks.handlePointerDown).toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it('previews the histogram passage on hover and keeps it selected on click', async () => {
    state.useRealTopicSelection = true;
    state.vm = {
      ...doneView,
      topics: [{ name: 'Topic', sentences: [1, 3] }],
      sentences: ['Sentence one.', 'Sentence two.', 'Sentence three.'],
      allSummaryCards: [
        { key: 'Topic#0#0', path: 'Topic', startSentence: 1, text: 'First passage summary' },
        { key: 'Topic#0#1', path: 'Topic', startSentence: 3, text: 'Second passage summary' },
      ],
    };
    state.sentenceMetrics = new Map([
      [1, { top: 10, bottom: 30 }],
      [3, { top: 50, bottom: 70 }],
    ]);
    const { container, root } = await renderApp();
    await act(async () => state.childProps.controls.onToggleQueryMode());
    const [firstBar, secondBar] = container.querySelectorAll('.canvas-query-histogram__row');
    const canvas = container.querySelector('.canvas-area');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100 });
    vi.spyOn(firstBar, 'getBoundingClientRect').mockReturnValue({ top: 10, bottom: 30 });
    vi.spyOn(secondBar, 'getBoundingClientRect').mockReturnValue({ top: 50, bottom: 70 });
    const summary = () => container.querySelector('[aria-label="Current topic summary"]');
    const mouseEvent = (type) => new MouseEvent(type, { bubbles: true });

    expect(summary()).toBeNull();
    await act(async () => secondBar.dispatchEvent(mouseEvent('mouseover')));
    expect(summary().textContent).toContain('Second passage summary');
    expect(summary().style.top).toBe('50px');
    await act(async () => secondBar.dispatchEvent(mouseEvent('mouseout')));
    expect(summary()).toBeNull();

    await act(async () => secondBar.click());
    expect(mocks.zoomToTopic).toHaveBeenCalledWith(
      'Topic',
      expect.objectContaining({ startSentence: 3 }),
    );
    expect(summary().textContent).toContain('Second passage summary');
    await act(async () => firstBar.dispatchEvent(mouseEvent('mouseover')));
    expect(summary().textContent).toContain('First passage summary');
    await act(async () => firstBar.dispatchEvent(mouseEvent('mouseout')));
    expect(summary().textContent).toContain('Second passage summary');
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    expect(summary()).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it('paints chat highlights but only focuses a deliberately selected event', async () => {
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    mocks.buildSentenceDomRange.mockReturnValue({ getBoundingClientRect: () => rect });
    const { root } = await renderApp();

    await act(async () => state.childProps.controls.onToggleChat());
    expect(state.childProps.controls.showChat).toBe(true);
    expect(state.childProps.chat.recordKey).toBe('record-1');
    await act(async () => state.childProps.chat.onHighlight({ startLine: 1, endLine: 2 }));
    expect(mocks.zoomToTarget).not.toHaveBeenCalled();
    await act(async () =>
      state.childProps.chat.onHighlight({ startLine: 1, endLine: 2 }, { focus: true }),
    );
    expect(mocks.zoomToTarget).toHaveBeenCalledWith(rect);
    await act(async () => state.childProps.chat.onClearHighlights());
    await act(async () => state.childProps.chat.onClose());
    expect(state.childProps.chat).toBeDefined();
    await act(async () => root.unmount());
  });

  it('does not start a pan from a control inside the topic rail', async () => {
    const { container, root } = await renderApp();
    const canvas = container.querySelector('.canvas-area');
    const rail = document.createElement('aside');
    rail.className = 'canvas-topic-hierarchy';
    const button = document.createElement('button');
    rail.appendChild(button);
    canvas.appendChild(rail);
    mocks.handlePointerDown.mockClear();
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(mocks.handlePointerDown).not.toHaveBeenCalled();
    rail.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(mocks.handlePointerDown).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
  });

  it.each([null, { clientHeight: 500 }])(
    'tolerates a canvas wrapper without a focus method: %s',
    async (canvasWrapElement) => {
      state.canvasWrapElement = canvasWrapElement;
      const { container, root } = await renderApp();
      expect(() =>
        container
          .querySelector('.canvas-area')
          .dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })),
      ).not.toThrow();
      expect(mocks.handlePointerDown).toHaveBeenCalledOnce();
      await act(async () => root.unmount());
    },
  );

  // Regression: a DONE-to-DONE replacement (import over an open record) never passes
  // through non-DONE, so nothing else unmounts the canvas; chat evidence and session
  // state from the old content must not survive.
  it('remounts the canvas when the content revision changes', async () => {
    state.record = { ...state.record, contentRevision: 'rev-a' };
    const { root } = await renderApp();

    await act(async () => state.childProps.controls.onToggleChat());
    await act(async () => state.childProps.chat.onHighlight({ startLine: 1, endLine: 2 }));
    expect(state.childProps.controls.showChat).toBe(true);

    // An equivalent rewrite of the same revision keeps the canvas as it is.
    state.record = { ...state.record, updatedAt: 1 };
    await act(async () => root.render(<App initialKey="record-1" />));
    expect(state.childProps.controls.showChat).toBe(true);

    state.record = { ...state.record, contentRevision: 'rev-b' };
    await act(async () => root.render(<App initialKey="record-1" />));
    expect(state.childProps.controls.showChat).toBe(false);
    const lastHighlightCall = useChatHighlights.mock.calls.at(-1)[0];
    expect(lastHighlightCall.sentenceNumbers).toEqual([]);

    await act(async () => root.unmount());
  });

  it('suppresses summary-only behavior when summaries are disabled', async () => {
    state.vm = { ...doneView, summariesDisabled: true };
    const { root } = await renderApp();
    expect(state.childProps.rail.currentTopicSummary).toBeNull();
    expect(state.childProps.controls.summaryModeAvailable).toBe(false);
    await act(async () => state.childProps.controls.onToggleSummaryMode());
    expect(mocks.captureAnchor).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });
});

describe('App topic source switcher', () => {
  const summaryTree = (status = 'done') => ({
    version: 1,
    contentRevision: 'rev-a',
    status,
    updatedAt: Date.now(),
    stage: status === 'running' ? 'passages' : 'done',
    progress: { done: 1, total: 4 },
    rootId: 'r',
    nodes: {
      p: { id: 'p', kind: 'passage', title: 'Passage', children: [], sentences: [1] },
      t: { id: 't', kind: 'topic', title: 'Tree topic', children: ['p'], sentences: [1] },
      r: { id: 'r', kind: 'root', title: 'Article', children: ['t'], sentences: [1] },
    },
  });

  beforeEach(() => {
    state.record = {
      key: 'record-1',
      status: 'done',
      contentRevision: 'rev-a',
      topics: [{ name: 'Pipeline topic', sentences: [1] }],
      topic_summary_index: {},
    };
    state.error = null;
    state.isDeleted = false;
    state.vm = { ...doneView };
    state.vmInput = null;
    state.canvasWrapElement = { focus: mocks.canvasFocus, clientWidth: 800, clientHeight: 500 };
    state.childProps = {};
    vi.clearAllMocks();
    vi.spyOn(window, 'focus').mockImplementation(() => {});
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  const sourceButton = (container, label) =>
    [...container.querySelectorAll('.canvas-source-bar button')].find(
      (button) => button.textContent === label,
    );

  it('shows the pipeline topics by default', async () => {
    const { container, root } = await renderApp();
    expect(container.querySelector('.canvas-source-bar').textContent).toContain('Topics:');
    expect(sourceButton(container, 'Pipeline').className).toContain('active');
    expect(state.vmInput.record.topics).toEqual([{ name: 'Pipeline topic', sentences: [1] }]);
    await act(async () => root.unmount());
  });

  it('renders the summary tree as topics, without resplit', async () => {
    state.record = { ...state.record, summary_tree: summaryTree() };
    const { container, root } = await renderApp();
    await act(async () => sourceButton(container, 'Summary tree').click());
    expect(state.vmInput.record.topics).toEqual([{ name: 'Tree topic>Passage', sentences: [1] }]);
    expect(state.vmInput.record.topic_summary_index['Tree topic']).toBeTruthy();
    expect(state.vmInput.record.key).toBe('record-1');
    expect(state.childProps.rail.topicActions.map((action) => action.id)).toEqual(['to-chat']);
    expect(container.querySelector('.canvas-source-bar').textContent).toContain('0 topics');
    await act(async () => root.unmount());
  });

  it('shows an empty state with a build action when no summary tree exists', async () => {
    const buildSummaryTree = vi.fn(() => Promise.resolve({ ok: true }));
    const { container, root } = await renderApp('record-1', { recordSource: { buildSummaryTree } });
    state.childProps = {};
    await act(async () => sourceButton(container, 'Summary tree').click());
    expect(container.querySelector('.canvas-source-state').textContent).toMatch(/No summary tree/);
    expect(state.childProps.rail).toBeUndefined();
    await act(async () => sourceButton(container, 'Build summary tree').click());
    expect(buildSummaryTree).toHaveBeenCalledWith('record-1', { fresh: false });
    await act(async () => root.unmount());
  });

  it('shows build progress instead of the canvas while the tree is running', async () => {
    state.record = { ...state.record, summary_tree: summaryTree('running') };
    const { container, root } = await renderApp();
    await act(async () => sourceButton(container, 'Summary tree').click());
    expect(container.querySelector('.canvas-source-state').textContent).toMatch(/being built/);
    expect(container.querySelector('.canvas-source-bar').textContent).toContain(
      'Summarizing passages 1/4',
    );
    await act(async () => root.unmount());
  });
});
