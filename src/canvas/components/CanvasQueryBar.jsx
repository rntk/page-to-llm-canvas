import React, { useState } from 'react';
import { QUERY_STATUS } from '../hooks/useTopicQueryRanking.js';

/**
 * Query input of the canvas query mode, with ranking progress and errors.
 * @param {object} props
 * @param {string} [props.initialQuery] Query of the retained results, restored on reopen.
 * @param {string} props.status One of QUERY_STATUS.
 * @param {string} [props.error]
 * @param {number} props.ranked Passages ranked so far.
 * @param {number} props.total Passages to rank.
 * @param {function(string): void} props.onSubmit
 * @param {function(): void} props.onStop
 * @param {function(): void} props.onClose Leaves query mode.
 * @returns {JSX.Element}
 */
export default function CanvasQueryBar({
  initialQuery = '',
  status,
  error,
  ranked,
  total,
  onSubmit,
  onStop,
  onClose,
}) {
  const [value, setValue] = useState(initialQuery);
  const isRunning = status === QUERY_STATUS.RUNNING;
  return (
    <form
      className="canvas-query-bar"
      role="search"
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(value);
      }}
    >
      <input
        className="canvas-query-bar__input"
        type="search"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="Rank topics by a query…"
        aria-label="Query"
        autoFocus
      />
      {isRunning ? (
        <button type="button" className="canvas-query-bar__btn" onClick={onStop}>
          Stop
        </button>
      ) : (
        <button type="submit" className="canvas-query-bar__btn" disabled={!value.trim()}>
          Rank
        </button>
      )}
      <span className="canvas-query-bar__status" role="status">
        {isRunning && `${ranked}/${total}`}
        {status === QUERY_STATUS.STOPPED && `Stopped at ${ranked}/${total}`}
      </span>
      <button
        type="button"
        className="canvas-query-bar__btn"
        onClick={onClose}
        title="Leave query mode"
        aria-label="Leave query mode"
      >
        ×
      </button>
      {status === QUERY_STATUS.ERROR && error && (
        <p className="canvas-query-bar__error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
