import React from 'react';

/**
 * A page's number in the project, as the project chat names it. Renders nothing for a page
 * without one (the chat cannot read it).
 * @param {{number?: number|null}} props
 */
export function PageNumber({ number }) {
  if (!number) return null;
  return (
    <span
      className="page-number"
      role="img"
      aria-label={`Page ${number}`}
      title={`Page ${number} in the project chat`}
    >
      #{number}
    </span>
  );
}
