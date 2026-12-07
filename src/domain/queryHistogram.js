const MIN_BAR_HEIGHT = 4;

/**
 * Lays query-ranked passages beside the article: each bar spans its sentences'
 * measured extent. Passages without measurements are skipped.
 *
 * Bars never cover each other: passages with the same extent (e.g. short
 * sentences sharing one line) split it evenly, and a partial overlap (a passage
 * ending on the line where the next starts) is divided at its midpoint.
 * @template {{sentenceNumbers: number[]}} T
 * @param {T[]} passages
 * @param {Map<number, {top: number, bottom: number}>} sentenceMetrics
 * @returns {Array<T & {top: number, height: number}>}
 */
export function layoutQueryBars(passages, sentenceMetrics) {
  if (!Array.isArray(passages) || !(sentenceMetrics instanceof Map)) return [];
  const measured = [];
  for (const passage of passages) {
    let top = Infinity;
    let bottom = -Infinity;
    for (const number of passage.sentenceNumbers) {
      const metric = sentenceMetrics.get(number);
      if (!metric) continue;
      top = Math.min(top, metric.top);
      bottom = Math.max(bottom, metric.bottom);
    }
    if (!Number.isFinite(top)) continue;
    measured.push({ passage, top, bottom });
  }
  // Stable sort keeps source order among equal extents.
  measured.sort((a, b) => a.top - b.top || a.bottom - b.bottom);

  const slots = [];
  for (let i = 0; i < measured.length; ) {
    const { top, bottom } = measured[i];
    let j = i + 1;
    while (j < measured.length && measured[j].top === top && measured[j].bottom === bottom) j += 1;
    const count = j - i;
    const share = (bottom - top) / count;
    for (let k = 0; k < count; k += 1) {
      slots.push({
        passage: measured[i + k].passage,
        top: top + share * k,
        bottom: top + share * (k + 1),
        fitted: count > 1,
      });
    }
    i = j;
  }

  for (let i = 1; i < slots.length; i += 1) {
    const prev = slots[i - 1];
    const slot = slots[i];
    if (slot.top >= prev.bottom) continue;
    const boundary = Math.max(prev.top, (slot.top + Math.min(prev.bottom, slot.bottom)) / 2);
    prev.bottom = boundary;
    prev.fitted = true;
    slot.top = boundary;
    slot.bottom = Math.max(slot.bottom, boundary);
    slot.fitted = true;
  }

  return slots.map(({ passage, top, bottom, fitted }) => ({
    ...passage,
    top,
    // A fitted bar must not grow back over its neighbor.
    height: fitted ? bottom - top : Math.max(MIN_BAR_HEIGHT, bottom - top),
  }));
}
