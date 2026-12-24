import React, { Activity, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRecord } from '../shared/hooks/useRecord.js';
import {
  buildTopicCards,
  getTopicTitleFontSize,
  getZoomAdjustedTitleFontSize,
  getZoomAdjustedCardWidth,
  getZoomAdjustedSummaryCardWidth,
  patchTopicCardsFromSummaryMetrics,
  COLUMN_GAP,
  RAIL_PADDING,
} from '../domain/topicCards.js';
import CanvasTopicHierarchyRail from './components/CanvasTopicHierarchyRail.jsx';
import CanvasSummaryView from './components/CanvasSummaryView.jsx';
import CanvasToolbar from './components/CanvasToolbar.jsx';
import CanvasStartupOverlay from './components/CanvasStartupOverlay.jsx';
import CanvasQueryBar from './components/CanvasQueryBar.jsx';
import CanvasQueryHistogram from './components/CanvasQueryHistogram.jsx';
import { useTopicQueryRanking } from './hooks/useTopicQueryRanking.js';
import ArticleHtml from './components/ArticleHtml.jsx';
import { useCanvasTransform } from './hooks/useCanvasTransform.js';
import { clampScale } from '../utils/canvasMath.js';
import { useCanvasAlignment } from './hooks/useCanvasAlignment.js';
import { useSentenceMetrics } from './hooks/useSentenceMetrics.js';
import { useSentenceHighlights, useChatHighlights } from './hooks/useSentenceHighlights.js';
import { useInitialView } from './hooks/useInitialView.js';
import { useCanvasRecordViewModel } from './hooks/useCanvasRecordViewModel.js';
import { useCanvasStartup } from './hooks/useCanvasStartup.js';
import { useCanvasTopicNavigation } from './hooks/useCanvasTopicNavigation.js';
import { useViewReturn } from './hooks/useViewReturn.js';
import { useSummaryCardRegistry } from './hooks/useSummaryCardRegistry.js';
import { useTopicSelection } from './hooks/useTopicSelection.js';
import { selectCurrentTopicSummary } from '../domain/summaryCards.js';
import { createResplitAction } from '../shared/runtime/topicResplit.js';
import { getFloatingSummaryFontSizes, getSummaryFontSizes } from '../utils/denseCardLayout.js';
import ArticleChat from '../chat/ArticleChat.jsx';
import { createToChatAction } from '../chat/topicScope.js';
import { buildSentenceDomRange } from '../highlights/sentenceHighlight.js';
import { PIPELINE_STATUS } from '../shared/runtime/contracts.js';
import {
  TOPIC_SOURCE,
  summaryTreeEmptyText,
  summaryTreeRevision,
  useSummaryTreeActions,
  useSummaryTreeState,
  useTopicSourceRecord,
} from '../shared/topicSource.js';
import TopicSourceSwitcher from '../components/TopicSourceSwitcher.jsx';
import SummaryTreeBar from '../components/SummaryTreeBar.jsx';

const noop = () => {};

/**
 * @param {{ initialKey: string, recordSource: object, onClose?: Function }} props
 * @returns {JSX.Element}
 */
export default function App({ initialKey, recordSource, onClose = noop }) {
  const { record, error, isDeleted } = useRecord(initialKey, recordSource);
  const closeSentRef = useRef(false);
  // Anything but a DONE record (e.g. still processing) closes the canvas.
  const isReady = record?.status === PIPELINE_STATUS.DONE;
  // A failed refresh keeps the last good record, so only a failed first load is fatal.
  const isUnusable =
    isDeleted || (record === null && Boolean(error)) || (record !== null && !isReady);

  useEffect(() => {
    if (!isUnusable) {
      closeSentRef.current = false;
      return;
    }
    if (closeSentRef.current) return;
    closeSentRef.current = true;
    onClose();
  }, [isUnusable, onClose]);

  const handleResplitAccepted = useCallback(() => {
    if (closeSentRef.current) return;
    closeSentRef.current = true;
    onClose();
  }, [onClose]);

  const [source, setSource] = useState(TOPIC_SOURCE.PIPELINE);
  const isSummaryTreeSource = source === TOPIC_SOURCE.SUMMARY_TREE;
  const summaryTree = useSummaryTreeState(record);
  const summaryTreeActions = useSummaryTreeActions(recordSource, initialKey);
  // The summary tree replaces only the topics and their summaries.
  const sourceRecord = useTopicSourceRecord(record, source, summaryTree);

  // Nothing to render until the record is DONE; unusable states close via the effect above.
  if (!isReady) return null;

  const sourceBar = (
    <div className="canvas-source-bar" onPointerDown={(event) => event.stopPropagation()}>
      <TopicSourceSwitcher source={source} onChange={setSource} />
      {isSummaryTreeSource && (
        <SummaryTreeBar
          status={summaryTree.status}
          tree={summaryTree.tree}
          notice={summaryTreeActions.notice}
          onBuild={summaryTreeActions.onBuild}
          onStop={summaryTreeActions.onStop}
        />
      )}
    </div>
  );

  if (!sourceRecord) {
    return (
      <div className="pagetollm-modal-root">
        <main className="pagetollm-body">
          <div className="pagetollm-canvas-main">
            {sourceBar}
            <div className="canvas-source-state" role="status">
              <p>{summaryTreeEmptyText(summaryTree.status)}</p>
              <button type="button" className="canvas-source-state__close" onClick={onClose}>
                Close
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Remount on revision, topic-source, or summary-tree change: chat evidence,
  // selections, and chat scopes are keyed to one source's sentences/topic paths.
  const sourceKey = isSummaryTreeSource
    ? `:${source}:${summaryTreeRevision(summaryTree) ?? ''}`
    : '';
  return (
    <CanvasApp
      key={`${record.contentRevision}${sourceKey}`}
      initialKey={initialKey}
      record={sourceRecord}
      recordSource={recordSource}
      onClose={onClose}
      onResplitAccepted={handleResplitAccepted}
      canResplit={!isSummaryTreeSource}
      sourceBar={sourceBar}
    />
  );
}

function CanvasApp({
  initialKey,
  record,
  recordSource,
  onClose,
  onResplitAccepted,
  canResplit = true,
  sourceBar = null,
}) {
  const [showSummaryModeRaw, setShowSummaryMode] = useState(false);
  const [showTopicHierarchy, setShowTopicHierarchy] = useState(true);
  // Query mode ranks topics against a query and swaps the rail for a histogram.
  // It reads the article, so it suspends summary mode.
  const [showQueryMode, setShowQueryMode] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const [scopeRequest, setScopeRequest] = useState(null);
  const handleScopeRequestHandled = useCallback(() => setScopeRequest(null), []);
  const [chatSentenceNumbers, setChatSentenceNumbers] = useState([]);
  const {
    selectedTarget,
    hoveredTarget,
    activeTarget,
    selectedLevel,
    setSelectedLevel,
    enterTopic,
    leaveTopic,
    toggleTopic,
    selectTopic,
    clearSelection,
  } = useTopicSelection();

  const articleTextRef = useRef(null);
  const summaryWrapRef = useRef(null);
  const summaryCardRegistry = useSummaryCardRegistry();
  const pendingChatHighlightLineRef = useRef(null);

  const applyVisualCardScale = useCallback(
    (visualScale) => {
      const group = summaryWrapRef.current;
      if (!group) return;
      const visualCardWidth = getZoomAdjustedCardWidth(visualScale);
      const visualSummaryWidth = getZoomAdjustedSummaryCardWidth(visualScale);
      const visualRailWidth =
        (selectedLevel + 1) * visualCardWidth + selectedLevel * COLUMN_GAP + RAIL_PADDING * 2;
      const visualTitleSize = getZoomAdjustedTitleFontSize(visualScale);

      group.classList.toggle('is-live-zoomed-out', visualScale < 1);

      group.style.setProperty('--topic-card-width', `${visualCardWidth}px`);
      group.style.setProperty('--current-summary-width', `${visualSummaryWidth}px`);
      group.style.setProperty('--canvas-topic-hierarchy-width', `${visualRailWidth}px`);
      group.style.setProperty('--canvas-zoom-title-font-size', `${visualTitleSize}px`);
      group.style.setProperty(
        '--canvas-zoom-youtube-font-size',
        `${getSummaryFontSizes({ titleFontSize: visualTitleSize }).youtube}px`,
      );
      group.style.setProperty(
        '--canvas-zoom-actions-font-size',
        `${getSummaryFontSizes({ titleFontSize: visualTitleSize }).actions}px`,
      );
      for (let level = 0; level <= selectedLevel; level += 1) {
        group.style.setProperty(
          `--topic-card-level-${level}-right`,
          `${RAIL_PADDING + level * (visualCardWidth + COLUMN_GAP)}px`,
        );
      }

      // Match the rail's zoom-based floating summary size during live wheel frames.
      const summaryFontSizes = getFloatingSummaryFontSizes(visualTitleSize);
      group.style.setProperty('--current-summary-kicker-font-size', `${summaryFontSizes.kicker}px`);
      group.style.setProperty('--current-summary-title-font-size', `${summaryFontSizes.title}px`);
      group.style.setProperty('--current-summary-text-font-size', `${summaryFontSizes.text}px`);
      group.style.setProperty(
        '--current-summary-youtube-font-size',
        `${summaryFontSizes.youtube}px`,
      );
      const currentSummary = group.querySelector('.canvas-topic-current-summary');
      currentSummary?.style.setProperty(
        '--current-summary-kicker-font-size',
        `${summaryFontSizes.kicker}px`,
      );
      currentSummary?.style.setProperty(
        '--current-summary-title-font-size',
        `${summaryFontSizes.title}px`,
      );
      currentSummary?.style.setProperty(
        '--current-summary-text-font-size',
        `${summaryFontSizes.text}px`,
      );
      currentSummary?.style.setProperty(
        '--current-summary-youtube-font-size',
        `${summaryFontSizes.youtube}px`,
      );
    },
    [selectedLevel],
  );

  const {
    scale,
    isCanvasDragging,
    isPanSmoothing,
    isFocusingHighlight,
    isCardZoomSmoothing,
    isZoomingToTarget,
    canvasWrapRef,
    canvasViewportRef,
    handlePointerDown,
    navigateCanvas,
    flashFocus,
    // Stable command handle (live reads, restoreView, setTransformNow, zoomToTarget).
    viewport,
  } = useCanvasTransform({
    contentRef: articleTextRef,
    onVisualScaleChange: applyVisualCardScale,
  });
  // Destructure stable commands for the React Compiler; pass the handle to other hooks.
  const { getWrapElement, readScale, markUserMoved } = viewport;

  const handleCanvasPointerDown = useCallback(
    (e) => {
      // Rail and histogram controls keep their native pointer behavior.
      if (
        e.target?.closest?.(
          '.canvas-topic-hierarchy button, .canvas-topic-hierarchy a, .canvas-topic-hierarchy input, .canvas-topic-hierarchy select, .canvas-topic-hierarchy textarea, .canvas-query-histogram button, .canvas-topic-current-summary a',
        )
      ) {
        return;
      }
      // handlePointerDown's preventDefault suppresses native focus; re-focus for shortcuts.
      const wrap = getWrapElement();
      if (wrap && typeof wrap.focus === 'function') {
        wrap.focus({ preventScroll: true });
      }
      try {
        window.focus();
      } catch (_) {
        /* noop */
      }
      handlePointerDown(e);
    },
    [handlePointerDown, getWrapElement],
  );

  const {
    topics,
    topicSentenceIndex,
    sentences,
    contentRevision,
    articleHtml,
    maxLevel,
    allSummaryCards,
    summaryCards,
    summariesDisabled,
    showSummaryMode,
  } = useCanvasRecordViewModel({
    record,
    selectedLevel,
    showSummaryModeRaw: showSummaryModeRaw && !showQueryMode,
  });

  const queryRanking = useTopicQueryRanking({
    recordSource,
    topics,
    sentences,
    title: record?.title || record?.sourceTitle || '',
  });
  const { stop: stopQuery } = queryRanking;
  // Any rail (hierarchy, summary cards, query histogram) reserves the left gutter.
  const hasRailGutter = showTopicHierarchy || showSummaryMode || showQueryMode;

  const { sentenceMetrics, summaryMetricsState, refreshSentenceRanges, hasSettledLayout } =
    useSentenceMetrics({
      articleTextRef,
      summaryWrapRef,
      summaryCardRegistry,
      // Measurement only needs the live scale, not the whole viewport handle.
      readScale,
      showSummaryMode,
      isZoomingToTarget,
      sentences,
      summaryCards,
      articleHtml,
    });

  const sourceDocument = useMemo(
    () => ({ html: articleHtml, sentences, sourceUrl: record?.sourceUrl }),
    [articleHtml, sentences, record?.sourceUrl],
  );

  const topicCards = useMemo(() => {
    if (showSummaryMode) {
      // Build topic structure, then patch positions from measured summary cards.
      const cards = buildTopicCards(topics, selectedLevel, new Map());
      return patchTopicCardsFromSummaryMetrics(cards, allSummaryCards, summaryMetricsState);
    }
    return buildTopicCards(topics, selectedLevel, sentenceMetrics);
  }, [
    topics,
    selectedLevel,
    sentenceMetrics,
    showSummaryMode,
    summaryMetricsState,
    allSummaryCards,
  ]);

  const cardWidth = getZoomAdjustedCardWidth(scale);
  const currentSummaryWidth = getZoomAdjustedSummaryCardWidth(scale);
  const railWidth = (selectedLevel + 1) * cardWidth + selectedLevel * COLUMN_GAP + RAIL_PADDING * 2;

  // Only title size and right offset change with zoom; the rail caches geometry.
  const zoomAdjustedTopicCards = useMemo(
    () =>
      topicCards.map((card) => ({
        ...card,
        titleFontSize: getTopicTitleFontSize({ scale, height: card.height }),
        right: RAIL_PADDING + card.levelIndex * (cardWidth + COLUMN_GAP),
      })),
    [scale, cardWidth, topicCards],
  );

  // Captures the reading column before mode/level changes; re-centers only when it drifts out of the comfort zone.
  const { captureAnchor, skipNextAlignment } = useCanvasAlignment({
    anchorRef: articleTextRef,
    viewport,
    flashFocus,
    deps: [showSummaryMode, selectedLevel, showTopicHierarchy, hasRailGutter],
  });

  // Remembers the view each topic jump leaves behind so one click/Backspace returns to it (and back).
  const { hasReturnPoint, captureReturnPoint, returnToCapturedView } = useViewReturn({
    viewport,
    showSummaryMode,
    setShowSummaryMode,
    skipNextAlignment,
  });

  // Summary card left of the article for the hovered/selected rail topic.
  // Suppressed in summary mode, where all summaries are already shown.
  const currentTopicSummary = useMemo(() => {
    if (summariesDisabled) return null;
    return selectCurrentTopicSummary({
      showSummaryMode,
      activeTopic: activeTarget,
      allSummaryCards,
    });
  }, [summariesDisabled, showSummaryMode, activeTarget, allSummaryCards]);

  useSentenceHighlights({
    showSummaryMode,
    topicSentenceIndex,
    selectedTopicKey: selectedTarget?.path ?? null,
    hoveredTopicKey: hoveredTarget?.path ?? null,
    articleHtml,
    refreshSentenceRanges,
  });

  useChatHighlights({
    showSummaryMode,
    sentenceNumbers: chatSentenceNumbers,
    articleHtml,
    refreshSentenceRanges,
  });

  // Keeps onHighlight identity stable; a change would reload chat history and clear streamed evidence mid-turn.
  const showSummaryModeRef = useRef(showSummaryMode);
  useEffect(() => {
    showSummaryModeRef.current = showSummaryMode;
  }, [showSummaryMode]);

  const handleChatHighlight = useCallback(
    ({ startLine, endLine }, { focus = false } = {}) => {
      // Only the first focused span captures the reader's pre-jump view.
      if (focus && pendingChatHighlightLineRef.current === null) {
        pendingChatHighlightLineRef.current = startLine;
        captureReturnPoint();
      }
      // The pending evidence zoom owns positioning after summary mode reflows.
      // Read mode from the ref so batched event replay keeps this guard.
      if (focus && showSummaryModeRef.current) skipNextAlignment();
      setShowSummaryMode(false);
      // Skip duplicate nonfocused ranges; focus still updates so painted evidence can re-zoom.
      setChatSentenceNumbers((current) => {
        const next = new Set(current);
        for (let line = startLine; line <= endLine; line += 1) next.add(line);
        if (!focus && next.size === current.length) return current;
        return Array.from(next).sort((a, b) => a - b);
      });
    },
    [skipNextAlignment, captureReturnPoint],
  );
  const handleClearChatHighlights = useCallback(
    () => setChatSentenceNumbers((current) => (current.length ? [] : current)),
    [],
  );

  useEffect(() => {
    if (showSummaryMode || pendingChatHighlightLineRef.current === null) return;
    const sentenceNumber = pendingChatHighlightLineRef.current;
    pendingChatHighlightLineRef.current = null;
    const { wordEntries, sentenceRanges } = refreshSentenceRanges();
    const range = buildSentenceDomRange(sentenceRanges, wordEntries, sentenceNumber);
    if (range) viewport.zoomToTarget(range.getBoundingClientRect());
  }, [chatSentenceNumbers, refreshSentenceRanges, showSummaryMode, viewport]);

  // ── Topic interaction ────────────────────────────────────────────────────

  const { zoomToTopic, panToTopic, handleNavigate, handleShowSourceSentences } =
    useCanvasTopicNavigation({
      showSummaryMode,
      setShowSummaryMode,
      summaryCardRegistry,
      summaryCards,
      summaryMetricsState,
      zoomAdjustedTopicCards,
      selectedLevel,
      selectedTarget,
      selectTopic,
      refreshSentenceRanges,
      viewport,
      flashFocus,
      navigateCanvas,
      skipNextAlignment,
      captureReturnPoint,
    });

  const handleTopicClick = useCallback(
    (target, card) => {
      toggleTopic(target);
      zoomToTopic(target.path, card);
    },
    [toggleTopic, zoomToTopic],
  );

  const topicActions = useMemo(() => {
    return [
      createToChatAction(({ path }) => {
        setScopeRequest({ paths: [path] });
        setShowChat(true);
      }),
      // Summary tree paths are not record topics, so they cannot be resplit.
      ...(canResplit
        ? [
            createResplitAction({
              topics,
              request: (topic) => recordSource.resplitTopic(initialKey, topic),
              onAccepted: onResplitAccepted,
            }),
          ]
        : []),
    ];
  }, [topics, recordSource, initialKey, onResplitAccepted, canResplit]);

  // Zoom without toggling selection: in summary mode `selectedTarget` drives the
  // preview's active card, so selecting here would latch a preview open.
  const handleSummaryCardZoom = useCallback(
    (card) => {
      zoomToTopic(card.path, card);
    },
    [zoomToTopic],
  );

  // ── Focus & Keyboard Shortcuts ──────────────────────────────────────────
  // The modal is an iframe; its key listeners only fire when it has focus, so
  // pull focus in on mount and on every click inside.
  useEffect(() => {
    try {
      window.focus();
    } catch (_) {
      /* noop */
    }
  }, []);

  useEffect(() => {
    const wrap = getWrapElement();
    if (wrap && typeof wrap.focus === 'function') {
      wrap.focus({ preventScroll: true });
    }
  }, [getWrapElement]);

  const zoomFromViewportCenter = useCallback(
    (factor) => {
      const wrap = getWrapElement();
      if (!wrap) return;
      const currentScale = readScale();
      const nextScale = clampScale(currentScale * factor);
      if (nextScale === currentScale) return;
      const cursor = { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 };
      viewport.zoomAtPoint(cursor, nextScale);
      flashFocus();
    },
    [flashFocus, getWrapElement, readScale, viewport],
  );

  const handleZoomIn = useCallback(() => zoomFromViewportCenter(1.2), [zoomFromViewportCenter]);

  const handleZoomOut = useCallback(
    () => zoomFromViewportCenter(1 / 1.2),
    [zoomFromViewportCenter],
  );

  const handleReset = useCallback(() => {
    markUserMoved();
    viewport.setTransformNow(1, { x: 40, y: 40 });
  }, [viewport, markUserMoved]);

  const handleToggleSummaryMode = useCallback(() => {
    if (summariesDisabled) return;
    // Content swaps wholesale, so reset vertical position to the top margin; horizontal stays.
    captureAnchor(true);
    if (showQueryMode) {
      // Summary mode replaces the article the histogram is aligned with; its Stop button goes too.
      stopQuery();
      setShowQueryMode(false);
      setShowSummaryMode(true);
      clearSelection();
      return;
    }
    setShowSummaryMode((v) => !v);
  }, [captureAnchor, clearSelection, summariesDisabled, showQueryMode, stopQuery]);

  const handleToggleQueryMode = useCallback(() => {
    // Summary mode swaps content; in article mode only a hidden hierarchy changes the rail gutter.
    if (showSummaryMode) captureAnchor(true);
    else if (!showTopicHierarchy) captureAnchor(false);
    if (showQueryMode) stopQuery();
    setShowQueryMode(!showQueryMode);
    clearSelection();
  }, [
    captureAnchor,
    clearSelection,
    showQueryMode,
    showSummaryMode,
    showTopicHierarchy,
    stopQuery,
  ]);

  const handleQueryBarEnter = useCallback(
    (bar) => enterTopic({ path: bar.path, cardKey: bar.key }),
    [enterTopic],
  );
  const handleQueryBarLeave = useCallback(
    (bar) => leaveTopic({ path: bar.path, cardKey: bar.key }),
    [leaveTopic],
  );
  const handleQueryBarSelect = useCallback(
    (bar) => {
      toggleTopic({ path: bar.path, cardKey: bar.key });
      zoomToTopic(bar.path, bar);
    },
    [toggleTopic, zoomToTopic],
  );

  const handleToggleTopicHierarchy = useCallback(() => {
    captureAnchor(false);
    setShowTopicHierarchy((v) => !v);
  }, [captureAnchor]);

  const handleToggleChat = useCallback(() => setShowChat((value) => !value), []);

  const handleCloseChat = useCallback(() => setShowChat(false), []);

  const handleLevelChange = useCallback(
    (level) => {
      // Same level is a no-op; skipping avoids stranding a captured anchor the next switch would mis-consume.
      if (level === selectedLevel) return;
      captureAnchor(false);
      setSelectedLevel(level);
      clearSelection();
    },
    [captureAnchor, clearSelection, selectedLevel, setSelectedLevel],
  );

  // ── Opening view: leaf level, zoomed out ~3 clicks, first topic's summary ──
  // One-time three-phase machine in useInitialView, run once measurement completes.
  const { isSettled: isInitialViewSettled } = useInitialView({
    topics,
    sentenceMetrics,
    maxLevel,
    selectedLevel,
    setSelectedLevel,
    viewport,
    showSummaryMode,
    summaryCards,
    zoomAdjustedTopicCards,
    summaryMetricsState,
    panToTopic,
    selectTopic,
  });

  // ── Opening sequence ─────────────────────────────────────────────────────
  // Measurement and the opening view move the canvas repeatedly; hide the (fully
  // rendered) canvas behind an opaque overlay until both settle, then reveal once.
  // See useCanvasStartup.
  const hasCanvasContent = topics.length > 0 || sentences.length > 0;
  const { isEntering, showOverlay, isOverlayLeaving, progress, statusLabel } = useCanvasStartup({
    hasContent: hasCanvasContent,
    layoutSettled: hasSettledLayout,
    viewSettled: isInitialViewSettled,
  });

  // ── Render ───────────────────────────────────────────────────────────────

  return (
    <div className="pagetollm-modal-root">
      <main className="pagetollm-body">
        <div className="pagetollm-canvas-main">
          <div
            ref={canvasWrapRef}
            className={`canvas-area${isCanvasDragging ? ' is-dragging' : ''}${isPanSmoothing ? ' is-pan-smoothing' : ''}`}
            onPointerDown={handleCanvasPointerDown}
            tabIndex={0}
          >
            <div
              ref={canvasViewportRef}
              className={`canvas-viewport${isFocusingHighlight ? ' is-focusing-highlight' : ''}${isCardZoomSmoothing ? ' is-card-zoom-smoothing' : ''}`}
            >
              <div
                ref={summaryWrapRef}
                className={`canvas-article-with-summaries${hasRailGutter ? ' has-topic-hierarchy' : ''}${showSummaryMode ? ' is-summary-mode' : ''}${showQueryMode ? ' is-query-mode' : ''}`}
                style={{
                  '--current-summary-width-fallback': `${currentSummaryWidth}px`,
                }}
              >
                {showSummaryMode ? (
                  <CanvasSummaryView
                    cards={summaryCards}
                    activeTopic={activeTarget}
                    hoveredTopic={hoveredTarget}
                    cardRegistry={summaryCardRegistry}
                    contentRef={articleTextRef}
                    onTopicEnter={enterTopic}
                    onTopicLeave={leaveTopic}
                    onShowSource={handleShowSourceSentences}
                    onZoomToCard={handleSummaryCardZoom}
                    source={sourceDocument}
                    previewWidth={currentSummaryWidth}
                  />
                ) : (
                  <ArticleHtml html={articleHtml} articleTextRef={articleTextRef} />
                )}

                {showQueryMode && (
                  <CanvasQueryHistogram
                    passages={queryRanking.passages}
                    scores={queryRanking.scores}
                    sentenceMetrics={sentenceMetrics}
                    width={railWidth}
                    activeKey={activeTarget?.cardKey ?? null}
                    hasSelection={Boolean(selectedTarget)}
                    allSummaryCards={summariesDisabled ? undefined : allSummaryCards}
                    sentences={sentences}
                    sourceUrl={record?.sourceUrl}
                    scale={scale}
                    onEnter={handleQueryBarEnter}
                    onLeave={handleQueryBarLeave}
                    onSelect={handleQueryBarSelect}
                    onCancelSelection={clearSelection}
                  />
                )}
                <CanvasTopicHierarchyRail
                  show={(showTopicHierarchy || showSummaryMode) && !showQueryMode}
                  selectedLevel={selectedLevel}
                  topicCards={zoomAdjustedTopicCards}
                  railWidth={railWidth}
                  cardWidth={cardWidth}
                  activeTopic={activeTarget}
                  selectedTopic={selectedTarget}
                  onTopicEnter={enterTopic}
                  onTopicLeave={leaveTopic}
                  onTopicClick={handleTopicClick}
                  topicActions={topicActions}
                  onCancelTopicSelection={clearSelection}
                  currentTopicSummary={currentTopicSummary}
                  sentences={sentences}
                  sourceUrl={record?.sourceUrl}
                  scale={scale}
                  isEntering={isEntering}
                  layoutKey={`${showSummaryMode ? 'summary' : 'article'}:${selectedLevel}`}
                />
              </div>
            </div>
            {showOverlay && (
              <CanvasStartupOverlay
                progress={progress}
                label={statusLabel}
                isLeaving={isOverlayLeaving}
              />
            )}
          </div>

          {sourceBar}
          {showQueryMode && (
            <CanvasQueryBar
              initialQuery={queryRanking.query}
              status={queryRanking.status}
              error={queryRanking.error}
              ranked={queryRanking.scores.size}
              total={queryRanking.passages.length}
              onSubmit={queryRanking.run}
              onStop={queryRanking.stop}
              onClose={handleToggleQueryMode}
            />
          )}
          <CanvasToolbar
            onClose={onClose}
            onNavigate={handleNavigate}
            onZoomIn={handleZoomIn}
            onZoomOut={handleZoomOut}
            onReset={handleReset}
            showSummaryMode={showSummaryMode}
            onToggleSummaryMode={handleToggleSummaryMode}
            summaryModeAvailable={!summariesDisabled}
            showTopicHierarchy={showTopicHierarchy}
            onToggleTopicHierarchy={handleToggleTopicHierarchy}
            selectedLevel={selectedLevel}
            maxLevel={maxLevel}
            onLevelChange={handleLevelChange}
            showChat={showChat}
            onToggleChat={handleToggleChat}
            showQueryMode={showQueryMode}
            onToggleQueryMode={handleToggleQueryMode}
            hasReturnPoint={hasReturnPoint}
            onReturnToView={returnToCapturedView}
          />
          <Activity mode={showChat ? 'visible' : 'hidden'}>
            <div className="canvas-chat-panel">
              <ArticleChat
                topics={topics}
                scopeRequest={scopeRequest}
                onScopeRequestHandled={handleScopeRequestHandled}
                recordKey={initialKey}
                sentences={sentences}
                contentRevision={contentRevision}
                onHighlight={handleChatHighlight}
                onClearHighlights={handleClearChatHighlights}
                onClose={handleCloseChat}
              />
            </div>
          </Activity>
        </div>
      </main>
    </div>
  );
}
