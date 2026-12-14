import React from 'react';
import YouTubeTimestampButton from '../../components/YouTubeTimestampButton.jsx';
import { getZoomAdjustedTitleFontSize } from '../../domain/topicCards.js';
import { getFloatingSummaryFontSizes } from '../../utils/denseCardLayout.js';
import { getYouTubeTimestampLink, getYouTubeVideoId } from '../../utils/youtubeTimestamp.js';

/**
 * Floating summary aligned with the active topic card or histogram bar.
 * @param {object} props
 * @param {?object} props.currentTopicSummary
 * @param {?{top: number}} props.anchorCard
 * @param {?HTMLElement} props.anchorElement
 * @param {boolean} [props.hasSelection]
 * @param {function(): void} [props.onCancelSelection]
 * @param {string[]} [props.sentences]
 * @param {string} [props.sourceUrl]
 * @param {number} [props.scale]
 * @returns {JSX.Element|null}
 */
export default function CanvasCurrentTopicSummary({
  currentTopicSummary,
  anchorCard,
  anchorElement,
  hasSelection,
  onCancelSelection,
  sentences,
  sourceUrl,
  scale,
}) {
  const hasCurrentTopicSummary = Boolean(currentTopicSummary);
  const summaryTop = anchorCard?.top ?? 0;
  // The floating summary scales with zoom, independent of its anchor's height cap.
  const summaryFontSizes = React.useMemo(
    () => getFloatingSummaryFontSizes(getZoomAdjustedTitleFontSize(scale)),
    [scale],
  );
  const summaryYouTubeLink = React.useMemo(
    () =>
      currentTopicSummary && getYouTubeVideoId(sourceUrl)
        ? getYouTubeTimestampLink({
            sourceUrl,
            sentences,
            sourceSentences: currentTopicSummary.sourceSentences,
          })
        : null,
    [currentTopicSummary, sourceUrl, sentences],
  );

  // Publish summary height for the viewport clamp in modal.css.
  const summaryRef = React.useRef(null);
  const [offscreenAnchor, setOffscreenAnchor] = React.useState(null);
  const isSummaryAnchorInView = !anchorElement || offscreenAnchor !== anchorElement;

  // Panning bypasses React; watch canvas styles to hide offscreen summaries.
  React.useLayoutEffect(() => {
    const canvasArea = anchorElement?.closest('.canvas-area');
    const canvasViewport = anchorElement?.closest('.canvas-viewport');
    if (!hasCurrentTopicSummary || !anchorElement || !canvasArea) return undefined;

    let frame = 0;
    const updateVisibility = () => {
      frame = 0;
      const anchorRect = anchorElement.getBoundingClientRect();
      const canvasRect = canvasArea.getBoundingClientRect();
      const isInView = anchorRect.bottom > canvasRect.top && anchorRect.top < canvasRect.bottom;
      setOffscreenAnchor(isInView ? null : anchorElement);
    };
    const scheduleVisibilityUpdate = () => {
      if (!frame) frame = window.requestAnimationFrame(updateVisibility);
    };

    updateVisibility();
    const styleObserver =
      canvasViewport && typeof window.MutationObserver !== 'undefined'
        ? new window.MutationObserver(scheduleVisibilityUpdate)
        : null;
    styleObserver?.observe(canvasViewport, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    });

    const resizeObserver =
      typeof window.ResizeObserver !== 'undefined'
        ? new window.ResizeObserver(scheduleVisibilityUpdate)
        : null;
    resizeObserver?.observe(canvasArea);
    resizeObserver?.observe(anchorElement);
    window.addEventListener('resize', scheduleVisibilityUpdate);

    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      styleObserver?.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', scheduleVisibilityUpdate);
    };
  }, [anchorCard, anchorElement, hasCurrentTopicSummary]);

  React.useLayoutEffect(() => {
    const el = summaryRef.current;
    if (!el) return;
    el.style.setProperty('--current-summary-height', `${el.offsetHeight}px`);
    // `scale` is its own dep: it drives --current-summary-width, so text rewraps
    // even once the font sizes saturate.
  }, [
    currentTopicSummary,
    isSummaryAnchorInView,
    scale,
    summaryFontSizes.kicker,
    summaryFontSizes.title,
    summaryFontSizes.text,
  ]);

  React.useEffect(() => {
    if (!onCancelSelection || (!hasSelection && !hasCurrentTopicSummary)) {
      return undefined;
    }

    const handleKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onCancelSelection();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [hasSelection, hasCurrentTopicSummary, onCancelSelection]);

  if (!currentTopicSummary || !isSummaryAnchorInView) return null;

  return (
    <aside
      ref={summaryRef}
      className="canvas-topic-current-summary"
      aria-label="Current topic summary"
      style={{
        // Placement is inline so the card stays pinned left of the rail even if
        // modal.css lags the JS bundle (else it falls into flex flow over the rail).
        position: 'absolute',
        left: 0,
        top: summaryTop,
        '--current-summary-top': `${summaryTop}px`,
        '--current-summary-kicker-font-size': `${summaryFontSizes.kicker}px`,
        '--current-summary-title-font-size': `${summaryFontSizes.title}px`,
        '--current-summary-text-font-size': `${summaryFontSizes.text}px`,
        '--current-summary-youtube-font-size': `${summaryFontSizes.youtube}px`,
      }}
    >
      <article className="canvas-summary-view__card is-active">
        <header className="canvas-summary-view__card-header canvas-summary-view__card-header--stacked">
          <div className="canvas-summary-view__card-title-block">
            <span className="canvas-summary-view__card-kicker">Summary</span>
            <span key={currentTopicSummary.key} className="canvas-summary-view__card-path">
              {currentTopicSummary.path}
            </span>
          </div>
          <YouTubeTimestampButton link={summaryYouTubeLink} />
        </header>
        {currentTopicSummary.text && (
          <p key={currentTopicSummary.key} className="canvas-summary-view__card-text">
            {currentTopicSummary.text}
          </p>
        )}
      </article>
    </aside>
  );
}
