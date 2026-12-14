import React from 'react';
import { relevanceBand } from '../../core/canvasQuery/topicQueryPrompts.js';
import { layoutQueryBars } from '../../domain/queryHistogram.js';
import { selectCurrentTopicSummary } from '../../domain/summaryCards.js';
import CanvasCurrentTopicSummary from './CanvasCurrentTopicSummary.jsx';

/**
 * Relevance histogram that replaces the topic rail in query mode. Bar length is
 * P(relevant) of the passage beside it; unranked passages show as empty slots.
 * @param {object} props
 * @param {Array<{key: string, path: string, displayName: string, sentenceNumbers: number[],
 *   startSentence: number, endSentence: number}>} props.passages
 * @param {Map<string, number>} props.scores Passage key → P(relevant).
 * @param {Map<number, {top: number, bottom: number}>} props.sentenceMetrics
 * @param {number} props.width Histogram width in canvas px.
 * @param {string|null} [props.activeKey]
 * @param {boolean} [props.hasSelection]
 * @param {Array} [props.allSummaryCards]
 * @param {string[]} [props.sentences]
 * @param {string} [props.sourceUrl]
 * @param {number} [props.scale]
 * @param {function(object): void} props.onEnter
 * @param {function(object): void} props.onLeave
 * @param {function(object): void} props.onSelect
 * @param {function(): void} [props.onCancelSelection]
 * @returns {JSX.Element}
 */
export default function CanvasQueryHistogram({
  passages,
  scores,
  sentenceMetrics,
  width,
  activeKey = null,
  hasSelection,
  allSummaryCards,
  sentences,
  sourceUrl,
  scale,
  onEnter,
  onLeave,
  onSelect,
  onCancelSelection,
}) {
  const bars = React.useMemo(
    () => layoutQueryBars(passages, sentenceMetrics),
    [passages, sentenceMetrics],
  );
  const ranks = React.useMemo(() => {
    const ordered = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    return new Map(ordered.map(([key], index) => [key, index + 1]));
  }, [scores]);

  const activeBar = bars.find((bar) => bar.key === activeKey) ?? null;
  const [activeBarElement, setActiveBarElement] = React.useState(null);
  const currentTopicSummary = selectCurrentTopicSummary({
    showSummaryMode: false,
    activeTopic: activeBar,
    allSummaryCards,
  });

  return (
    <>
      <div
        className="canvas-query-histogram"
        style={{ '--canvas-query-width-fallback': `${width}px` }}
        aria-label="Query relevance"
      >
        <div className="canvas-query-histogram__axis" aria-hidden="true" />
        {bars.map((bar) => {
          const probability = scores.get(bar.key);
          const isRanked = Number.isFinite(probability);
          const band = isRanked ? relevanceBand(probability) : 'pending';
          const percent = isRanked ? Math.round(probability * 100) : null;
          const label = isRanked
            ? `${bar.path}: ${percent}% relevant (rank ${ranks.get(bar.key)} of ${scores.size}), sentences ${bar.startSentence}-${bar.endSentence}`
            : `${bar.path}: not ranked yet`;
          return (
            <button
              key={bar.key}
              ref={activeBar === bar && currentTopicSummary ? setActiveBarElement : null}
              type="button"
              className={`canvas-query-histogram__row is-${band}${activeKey === bar.key ? ' is-active' : ''}`}
              style={{
                top: `${bar.top}px`,
                height: `${bar.height}px`,
                '--canvas-query-fill': `${isRanked ? Math.max(probability * 100, 0.5) : 0}%`,
              }}
              title={label}
              aria-label={label}
              onMouseEnter={() => onEnter(bar)}
              onMouseLeave={() => onLeave(bar)}
              onClick={() => onSelect(bar)}
            >
              <span className="canvas-query-histogram__bar" />
              {isRanked && (
                <span className="canvas-query-histogram__label">
                  <span className="canvas-query-histogram__percent">{percent}%</span>{' '}
                  {bar.displayName}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <CanvasCurrentTopicSummary
        currentTopicSummary={currentTopicSummary}
        anchorCard={activeBar}
        anchorElement={activeBarElement}
        hasSelection={hasSelection}
        onCancelSelection={onCancelSelection}
        sentences={sentences}
        sourceUrl={sourceUrl}
        scale={scale}
      />
    </>
  );
}
