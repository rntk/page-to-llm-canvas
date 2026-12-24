import { describe, it, expect } from 'vitest';
import {
  splitTopicPath,
  buildTopicSentenceIndex,
  getMaxTopicLevel,
  getTopicSentenceNumbers,
  getTopicPaths,
} from './topicDomain.js';
import {
  getZoomAdjustedCardWidth,
  getZoomAdjustedTitleFontSize,
  getZoomAdjustedSummaryCardWidth,
  getTopicTitleFontSize,
  buildTopicCards,
  resolveColumnOverlaps,
  patchTopicCardsFromSummaryMetrics,
  getSummaryCardKeyPath,
  CARD_WIDTH,
  SUMMARY_CARD_WIDTH,
  SUMMARY_CARD_MAX_WIDTH,
} from './topicCards.js';
import { buildSummaryCards } from './summaryCards.js';

describe('splitTopicPath', () => {
  it.each([
    ['splits a hierarchical path into parts', 'A > B > C', ['A', 'B', 'C']],
    ['returns a single-element array for a flat name', 'Tech', ['Tech']],
    ['handles paths without spaces around >', 'A>B>C', ['A', 'B', 'C']],
    ['returns empty array for null', null, []],
    ['returns empty array for empty string', '', []],
    ['filters empty segments', '>A>>B>', ['A', 'B']],
  ])('%s', (_description, input, expected) => {
    expect(splitTopicPath(input)).toEqual(expected);
  });
});

describe('getMaxTopicLevel', () => {
  it.each([
    ['returns 0 for empty array', [], 0],
    ['returns 0 for non-array', null, 0],
    ['returns 0 for null topic entries', [null], 0],
    ['returns 0 for flat topics', [{ name: 'Tech' }], 0],
    ['ignores null entries among valid topics', [null, { name: 'Tech > AI' }], 1],
    [
      'returns max depth across all topics',
      [{ name: 'Tech' }, { name: 'Tech > AI > Models' }, { name: 'Science > Bio' }],
      2,
    ],
  ])('%s', (_description, topics, expected) => {
    expect(getMaxTopicLevel(topics)).toBe(expected);
  });
});

describe('getTopicSentenceNumbers', () => {
  it('returns empty array for null topic', () => {
    expect(getTopicSentenceNumbers(null)).toEqual([]);
  });

  it('returns sorted sentences', () => {
    const topic = { sentences: [5, 3, 4] };
    expect(getTopicSentenceNumbers(topic)).toEqual([3, 4, 5]);
  });

  it('filters out non-positive integers', () => {
    const topic = { sentences: [0, -1, 2, 1.5, 3] };
    expect(getTopicSentenceNumbers(topic)).toEqual([2, 3]);
  });

  it('returns empty array when sentences are missing', () => {
    const topic = {};
    expect(getTopicSentenceNumbers(topic)).toEqual([]);
  });
});

describe('buildTopicSentenceIndex', () => {
  it('indexes each topic path with descendant sentence aggregation', () => {
    const index = buildTopicSentenceIndex([
      { name: 'Tech', sentences: [1] },
      { name: 'Tech>AI', sentences: [2, 3] },
      { name: 'Tech > AI > Models', sentences: [3, 4] },
      { name: 'Science', sentences: [9] },
    ]);

    expect([...index.get('Tech')].sort((left, right) => left - right)).toEqual([1, 2, 3, 4]);
    expect([...index.get('Tech > AI')].sort((left, right) => left - right)).toEqual([2, 3, 4]);
    expect([...index.get('Tech > AI > Models')]).toEqual([3, 4]);
    expect([...index.get('Science')]).toEqual([9]);
  });

  it('skips topics without a path or sentence numbers', () => {
    const index = buildTopicSentenceIndex([
      { name: '', sentences: [1] },
      { name: 'Tech', sentences: [] },
      { name: 'Science', sentences: [] },
    ]);

    expect(index.has('Tech')).toBe(false);
    expect(index.has('Science')).toBe(false);
  });
});

describe('getTopicPaths', () => {
  it('lists every path and ancestor, including topics without sentences', () => {
    expect(
      getTopicPaths([
        { name: 'Tech>AI', sentences: [2] },
        { name: 'Tech > AI > Models', sentences: [] },
        { name: 'Science' },
        { name: '', sentences: [1] },
      ]),
    ).toEqual(['Tech', 'Tech > AI', 'Tech > AI > Models', 'Science']);
  });
});

describe('getZoomAdjustedCardWidth', () => {
  it('returns CARD_WIDTH at scale 1', () => {
    expect(getZoomAdjustedCardWidth(1)).toBe(CARD_WIDTH);
  });

  it('grows when zoomed out (scale < 1)', () => {
    expect(getZoomAdjustedCardWidth(0.5)).toBeGreaterThan(CARD_WIDTH);
  });

  it('returns CARD_WIDTH when zoomed in (scale > 1)', () => {
    expect(getZoomAdjustedCardWidth(2)).toBe(CARD_WIDTH);
  });
});

describe('getZoomAdjustedSummaryCardWidth', () => {
  it('returns SUMMARY_CARD_WIDTH at scale 1', () => {
    expect(getZoomAdjustedSummaryCardWidth(1)).toBe(SUMMARY_CARD_WIDTH);
  });

  it('grows when zoomed out', () => {
    expect(getZoomAdjustedSummaryCardWidth(0.5)).toBeGreaterThan(SUMMARY_CARD_WIDTH);
  });

  it('caps the summary card width at the minimum zoom', () => {
    expect(getZoomAdjustedSummaryCardWidth(0.1)).toBe(SUMMARY_CARD_MAX_WIDTH);
  });

  it('returns SUMMARY_CARD_WIDTH when zoomed in', () => {
    expect(getZoomAdjustedSummaryCardWidth(2)).toBe(SUMMARY_CARD_WIDTH);
  });
});

describe('getTopicTitleFontSize', () => {
  it('returns a positive number for default params', () => {
    const size = getTopicTitleFontSize({ scale: 1, height: 72 });
    expect(size).toBeGreaterThan(0);
  });

  it('caps font size when height is very small', () => {
    const size = getTopicTitleFontSize({ scale: 1, height: 10 });
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(12);
  });

  it('grows font size when zoomed out', () => {
    const normal = getTopicTitleFontSize({ scale: 1, height: 72 });
    const zoomedOut = getTopicTitleFontSize({ scale: 0.5, height: 72 });
    expect(zoomedOut).toBeGreaterThan(normal);
  });

  it('lets compact cards use spare vertical space for one larger readable line', () => {
    const zoomedOut = getTopicTitleFontSize({ scale: 0.5, height: 56 });
    expect(zoomedOut).toBeGreaterThan(18);
  });

  it('uses default height when height is not finite', () => {
    const withHeight = getTopicTitleFontSize({ scale: 1, height: 72 });
    const withoutHeight = getTopicTitleFontSize({ scale: 1, height: NaN });
    expect(withHeight).toBe(withoutHeight);
  });
});

describe('getZoomAdjustedTitleFontSize', () => {
  it('keeps increasing throughout deep zoom-out without a generic card-height cap', () => {
    expect(getZoomAdjustedTitleFontSize(0.5)).toBeGreaterThan(getZoomAdjustedTitleFontSize(1));
    expect(getZoomAdjustedTitleFontSize(0.1)).toBeGreaterThan(getZoomAdjustedTitleFontSize(0.5));
  });
});

describe('buildTopicCards', () => {
  it('returns empty array for null topics', () => {
    expect(buildTopicCards(null, 0)).toEqual([]);
  });

  it('returns empty array for non-array topics', () => {
    expect(buildTopicCards('not array', 0)).toEqual([]);
  });

  it('builds a card for a single flat topic', () => {
    const topics = [{ name: 'Tech', sentences: [1, 2, 3] }];
    const cards = buildTopicCards(topics, 0);
    expect(cards).toHaveLength(1);
    expect(cards[0].displayName).toBe('Tech');
    expect(cards[0].depth).toBe(0);
    expect(cards[0].levelIndex).toBe(0);
  });

  it('builds cards for a two-level hierarchy at selectedLevel 1', () => {
    const topics = [
      { name: 'Tech > AI', sentences: [1, 2] },
      { name: 'Tech > Web', sentences: [3, 4] },
    ];
    const cards = buildTopicCards(topics, 1);
    expect(cards.length).toBeGreaterThanOrEqual(2);
    const names = cards.map((c) => c.displayName);
    expect(names).toContain('AI');
    expect(names).toContain('Web');
  });

  it('assigns increasing right positions per depth level', () => {
    const topics = [{ name: 'A > B', sentences: [1] }];
    const cards = buildTopicCards(topics, 1);
    const depth0 = cards.filter((c) => c.depth === 0);
    const depth1 = cards.filter((c) => c.depth === 1);
    if (depth0.length && depth1.length) {
      expect(depth1[0].right).toBeGreaterThan(depth0[0].right);
    }
  });

  it('sorts cards by levelIndex then top position', () => {
    const topics = [
      { name: 'Tech > A', sentences: [1] },
      { name: 'Tech > B', sentences: [2] },
    ];
    const cards = buildTopicCards(topics, 1);
    for (let i = 1; i < cards.length; i++) {
      const prev = cards[i - 1];
      const curr = cards[i];
      if (prev.levelIndex === curr.levelIndex) {
        expect(curr.top).toBeGreaterThanOrEqual(prev.top);
      } else {
        expect(curr.levelIndex).toBeGreaterThan(prev.levelIndex);
      }
    }
  });

  it('uses sentence metrics for layout when provided', () => {
    const metrics = new Map([
      [1, { top: 100, bottom: 150 }],
      [2, { top: 200, bottom: 250 }],
    ]);
    const topics = [{ name: 'Tech', sentences: [1, 2] }];
    const cards = buildTopicCards(topics, 0, metrics);
    expect(cards).toHaveLength(1);
    expect(cards[0].top).toBe(100);
  });

  it('emits one card per contiguous run for a non-contiguous topic', () => {
    const topics = [
      { name: 'News > Header', sentences: [1, 2] },
      { name: 'Body > Main', sentences: [3, 4, 5] },
      { name: 'News > Footer', sentences: [6, 7] },
    ];
    const cards = buildTopicCards(topics, 0);
    const newsCards = cards.filter((c) => c.fullPath === 'News');
    expect(newsCards).toHaveLength(2);
    expect(newsCards.map((c) => [c.startSentence, c.endSentence])).toEqual([
      [1, 2],
      [6, 7],
    ]);
  });

  it('gives each run of a non-contiguous topic its own non-overlapping fallback layout', () => {
    // "News" wraps around "Body" (header at 1-2, footer at 6-7). Without
    // measured metrics, the two News runs must not share one layout that
    // stacks them and stretches across the Body cards.
    const topics = [
      { name: 'News > Header', sentences: [1, 2] },
      { name: 'Body > Main', sentences: [3, 4, 5] },
      { name: 'News > Footer', sentences: [6, 7] },
    ];
    const cards = buildTopicCards(topics, 1);
    const level0 = cards.filter((c) => c.levelIndex === 0);
    expect(level0.map((c) => c.fullPath)).toEqual(['News', 'Body', 'News']);

    for (let i = 1; i < level0.length; i++) {
      const prev = level0[i - 1];
      expect(level0[i].top).toBeGreaterThanOrEqual(prev.top + prev.height);
    }

    // Each News run wraps only its own child, not the full column.
    const header = cards.find((c) => c.fullPath === 'News > Header');
    const footer = cards.find((c) => c.fullPath === 'News > Footer');
    const [newsTop, , newsBottom] = level0;
    expect(newsTop.top).toBe(header.top);
    expect(newsTop.top + newsTop.height).toBeLessThanOrEqual(footer.top);
    expect(newsBottom.top).toBe(footer.top);
  });

  it('never lets cards in a column overlap, even with corrupt sentence metrics', () => {
    // Sentence 2 is mis-measured far below the rest (e.g. fuzzy-matching a
    // repeated invisible preheader sentence to the wrong DOM text), stretching
    // News run 1 across the whole document.
    const metrics = new Map([
      [1, { top: 0, bottom: 30 }],
      [2, { top: 2000, bottom: 2030 }],
      [3, { top: 200, bottom: 300 }],
      [4, { top: 300, bottom: 400 }],
      [5, { top: 400, bottom: 500 }],
      [6, { top: 600, bottom: 650 }],
      [7, { top: 650, bottom: 700 }],
    ]);
    const topics = [
      { name: 'News > Header', sentences: [1, 2] },
      { name: 'Body > Main', sentences: [3, 4, 5] },
      { name: 'News > Footer', sentences: [6, 7] },
    ];
    const cards = buildTopicCards(topics, 0, metrics);
    const ordered = [...cards].sort((a, b) => a.top - b.top);
    expect(ordered.map((c) => c.fullPath)).toEqual(['News', 'Body', 'News']);
    for (let i = 1; i < ordered.length; i++) {
      const prev = ordered[i - 1];
      expect(ordered[i].top).toBeGreaterThanOrEqual(prev.top + prev.height);
    }
  });
});

describe('resolveColumnOverlaps', () => {
  const makeCard = (overrides) => ({
    key: 'A#0#0',
    fullPath: 'A',
    levelIndex: 0,
    startSentence: 1,
    top: 0,
    height: 72,
    ...overrides,
  });

  it('returns input unchanged shapes for empty or non-array input', () => {
    expect(resolveColumnOverlaps([])).toEqual([]);
    expect(resolveColumnOverlaps(null)).toBe(null);
  });

  it('leaves already-disjoint cards untouched', () => {
    const cards = [
      makeCard({ key: 'A#0#0', fullPath: 'A', startSentence: 1, top: 0, height: 72 }),
      makeCard({ key: 'B#0#0', fullPath: 'B', startSentence: 5, top: 100, height: 72 }),
    ];
    const resolved = resolveColumnOverlaps(cards);
    expect(resolved[0]).toMatchObject({ top: 0, height: 72 });
    expect(resolved[1]).toMatchObject({ top: 100, height: 72 });
  });

  it('clips a card that stretches over the next card in document order', () => {
    const cards = [
      makeCard({ key: 'A#0#0', fullPath: 'A', startSentence: 1, top: 0, height: 2000 }),
      makeCard({ key: 'B#0#0', fullPath: 'B', startSentence: 5, top: 400, height: 300 }),
    ];
    const [a, b] = resolveColumnOverlaps(cards);
    expect(a.top + a.height).toBeLessThanOrEqual(b.top);
    expect(b).toMatchObject({ top: 400, height: 300 });
  });

  it('pushes a card down when there is no room to clip the previous one', () => {
    const cards = [
      makeCard({ key: 'A#0#0', fullPath: 'A', startSentence: 1, top: 0, height: 72 }),
      makeCard({ key: 'B#0#0', fullPath: 'B', startSentence: 5, top: 10, height: 72 }),
    ];
    const [, b] = resolveColumnOverlaps(cards);
    expect(b.top).toBeGreaterThan(10);
  });

  it('never pushes a card more than the maximum away from its measured top', () => {
    const cards = [
      makeCard({ key: 'A#0#0', fullPath: 'A', startSentence: 1, top: 0, height: 72 }),
      makeCard({ key: 'B#0#0', fullPath: 'B', startSentence: 5, top: 10, height: 72 }),
    ];
    const [, b] = resolveColumnOverlaps(cards);
    expect(b.top).toBeLessThanOrEqual(10 + 18);
  });

  // Regression: pushing each card below the previous one's *pushed* bottom made
  // the correction compound, so a dense column (leaf topics of one or two
  // sentences) drifted hundreds of px below the article it annotates.
  it('does not accumulate the push down a dense column', () => {
    const cards = Array.from({ length: 40 }, (_, index) =>
      makeCard({
        key: `T${index}#0#0`,
        fullPath: `T${index}`,
        startSentence: index + 1,
        top: index * 30,
        height: 72,
      }),
    );
    const resolved = resolveColumnOverlaps(cards);
    for (const card of resolved) {
      const measuredTop = cards.find((c) => c.key === card.key).top;
      expect(card.top - measuredTop).toBeLessThanOrEqual(18);
    }
  });

  // Regression: the bounded push must not let the card after a corrected
  // inversion jump back above it — whether its own measurement resumes below
  // the inverted card's (100, 0, 10) or above it (100, 0, 110), since the
  // corrected position is higher than either.
  it.each([[[100, 0, 10]], [[100, 0, 110]]])(
    'keeps document order after correcting an inverted measurement (%j)',
    (measuredTops) => {
      const cards = measuredTops.map((top, index) =>
        makeCard({
          key: `T${index}#0#0`,
          fullPath: `T${index}`,
          startSentence: index + 1,
          top,
          height: 72,
        }),
      );
      const [first, second, third] = resolveColumnOverlaps(cards);

      expect(first.top).toBe(100);
      expect(second.top).toBeGreaterThan(first.top);
      expect(third.top).toBeGreaterThanOrEqual(second.top);
    },
  );

  it('only resolves overlaps within the same column', () => {
    const cards = [
      makeCard({
        key: 'A#0#0',
        fullPath: 'A',
        levelIndex: 0,
        startSentence: 1,
        top: 0,
        height: 500,
      }),
      makeCard({
        key: 'A > B#1#0',
        fullPath: 'A > B',
        levelIndex: 1,
        startSentence: 1,
        top: 0,
        height: 200,
      }),
    ];
    const resolved = resolveColumnOverlaps(cards);
    expect(resolved[0]).toMatchObject({ top: 0, height: 500 });
    expect(resolved[1]).toMatchObject({ top: 0, height: 200 });
  });
});

describe('patchTopicCardsFromSummaryMetrics', () => {
  // Minimal card factory matching the shape expected by the function.
  function makeTopicCard(overrides) {
    return {
      key: 'A#0#0',
      fullPath: 'A',
      displayName: 'A',
      sentenceCount: 1,
      startSentence: 1,
      endSentence: 3,
      top: 0,
      height: 72,
      titleFontSize: 12,
      depth: 0,
      levelIndex: 0,
      right: 24,
      ...overrides,
    };
  }

  // Minimal summary card factory.
  function makeSummaryCard(path, levelIndex, startSentence, runIndex = 0) {
    return {
      key: `${path}#${levelIndex}#${runIndex}`,
      path,
      name: path.split(' > ').pop(),
      text: '',
      sourceSentences: [],
      startSentence,
      levelIndex,
    };
  }

  it('returns overlap-resolved cards unchanged when metrics map is empty', () => {
    const card = makeTopicCard({ top: 50, height: 72 });
    const result = patchTopicCardsFromSummaryMetrics([card], [], new Map());
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ top: 50, height: 72 });
  });

  it('returns overlap-resolved cards unchanged when metrics is not a Map', () => {
    const card = makeTopicCard({ top: 50, height: 72 });
    const result = patchTopicCardsFromSummaryMetrics([card], [], null);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ top: 50, height: 72 });
  });

  it('patches card by exact key match', () => {
    const card = makeTopicCard({ key: 'A#0#0', fullPath: 'A', top: 0, height: 72 });
    const metrics = new Map([['A#0#0', { top: 200, height: 100 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [], metrics);
    expect(result[0]).toMatchObject({ top: 200, height: 100 });
  });

  it('patches card by ancestor path matching (metric path is ancestor of card)', () => {
    // Metric key has path "A", card fullPath is "A > B" -> card.fullPath.startsWith("A > ")
    const card = makeTopicCard({
      key: 'A > B#1#0',
      fullPath: 'A > B',
      startSentence: 1,
      endSentence: 3,
      top: 0,
      height: 72,
      levelIndex: 1,
    });
    const summaryCard = makeSummaryCard('A', 0, 1);
    const metrics = new Map([[summaryCard.key, { top: 100, height: 80 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [summaryCard], metrics);
    expect(result[0]).toMatchObject({ top: 100, height: 80 });
  });

  it('patches card by descendant path matching (metric path is descendant of card)', () => {
    // Metric key has path "A > B > C", card fullPath is "A" -> path.startsWith("A > ")
    const card = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 1,
      endSentence: 5,
      top: 0,
      height: 72,
      levelIndex: 0,
    });
    const summaryCard = makeSummaryCard('A > B > C', 2, 2);
    const metrics = new Map([[summaryCard.key, { top: 150, height: 90 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [summaryCard], metrics);
    expect(result[0]).toMatchObject({ top: 150, height: 90 });
  });

  it('accumulates bounding box across multiple matching metrics', () => {
    const card = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 1,
      endSentence: 10,
      top: 0,
      height: 72,
      levelIndex: 0,
    });
    const s1 = makeSummaryCard('A > B', 1, 2);
    const s2 = makeSummaryCard('A > C', 1, 7);
    const metrics = new Map([
      [s1.key, { top: 100, height: 60 }],
      [s2.key, { top: 200, height: 50 }],
    ]);
    // top=100, bottom=max(160,250)=250, height=150
    const result = patchTopicCardsFromSummaryMetrics([card], [s1, s2], metrics);
    expect(result[0].top).toBe(100);
    expect(result[0].height).toBe(150);
  });

  it('enforces minimum height of 72 when bounding box collapses', () => {
    const card = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 1,
      endSentence: 3,
      top: 0,
      height: 72,
      levelIndex: 0,
    });
    const s = makeSummaryCard('A > B', 1, 1);
    const metrics = new Map([[s.key, { top: 50, height: 0 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [s], metrics);
    expect(result[0].height).toBeGreaterThanOrEqual(72);
  });

  it('skips summary metrics whose startSentence is outside card sentence range', () => {
    const card = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 1,
      endSentence: 3,
      top: 10,
      height: 72,
      levelIndex: 0,
    });
    const s = makeSummaryCard('A > B', 1, 99);
    const metrics = new Map([[s.key, { top: 500, height: 100 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [s], metrics);
    expect(result[0].top).toBe(10);
  });

  it('always patches when card has startSentence=0 and endSentence=0', () => {
    const card = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 0,
      endSentence: 0,
      top: 0,
      height: 72,
      levelIndex: 0,
    });
    const s = makeSummaryCard('A > B', 1, 5);
    const metrics = new Map([[s.key, { top: 300, height: 80 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [s], metrics);
    expect(result[0].top).toBe(300);
    expect(result[0].height).toBe(80);
  });

  it('re-runs overlap resolution after patching', () => {
    const card1 = makeTopicCard({
      key: 'A#0#0',
      fullPath: 'A',
      startSentence: 1,
      endSentence: 2,
      top: 0,
      height: 72,
      levelIndex: 0,
    });
    const card2 = makeTopicCard({
      key: 'B#0#0',
      fullPath: 'B',
      startSentence: 5,
      endSentence: 6,
      top: 80,
      height: 72,
      levelIndex: 0,
    });
    const sA = makeSummaryCard('A', 0, 1);
    const sB = makeSummaryCard('B', 0, 5);
    const metrics = new Map([
      [sA.key, { top: 0, height: 72 }],
      [sB.key, { top: 10, height: 72 }],
    ]);
    const result = patchTopicCardsFromSummaryMetrics([card1, card2], [sA, sB], metrics);
    const sorted = result.slice().sort((a, b) => a.top - b.top);
    const [r1, r2] = sorted;
    // The patched cards collide (10 is inside the first card's 0-72 extent), so
    // the second is pushed down — but only as far as the push bound allows, so
    // it stays beside the summary card it was measured from.
    expect(r2.top).toBeGreaterThan(10);
    expect(r2.top).toBeLessThanOrEqual(10 + 18);
    expect(r1).toMatchObject({ top: 0 });
  });

  it('does not patch a card when no metric path matches its fullPath', () => {
    const card = makeTopicCard({
      key: 'Z#0#0',
      fullPath: 'Z',
      startSentence: 1,
      endSentence: 3,
      top: 20,
      height: 72,
      levelIndex: 0,
    });
    const s = makeSummaryCard('X', 0, 1);
    const metrics = new Map([[s.key, { top: 999, height: 200 }]]);
    const result = patchTopicCardsFromSummaryMetrics([card], [s], metrics);
    expect(result[0].top).toBe(20);
    expect(result[0].height).toBe(72);
  });
});

describe('parent/child containment', () => {
  it('keeps a child inside a parent that was clipped to clear its next sibling', () => {
    // Parent and child cover the same single sentence, so both measure the same
    // box. The parent's column has a sibling starting right below, so the
    // parent is clipped; the child's column has room. Without containment the
    // child would keep its full extent and stick out below the parent.
    const topics = [
      { name: 'Software Engineering', sentences: [5] },
      { name: 'Software Engineering > Software Factory', sentences: [5] },
      { name: 'Next Topic', sentences: [6, 7] },
    ];
    const metrics = new Map([
      [5, { top: 112, bottom: 220 }],
      [6, { top: 198, bottom: 230 }],
      [7, { top: 230, bottom: 260 }],
    ]);
    const cards = buildTopicCards(topics, 1, metrics);
    const parent = cards.find((c) => c.fullPath === 'Software Engineering');
    const child = cards.find((c) => c.fullPath === 'Software Engineering > Software Factory');
    expect(parent).toMatchObject({ top: 112, height: 78 });
    expect(child.top).toBeGreaterThanOrEqual(parent.top);
    expect(child.top + child.height).toBeLessThanOrEqual(parent.top + parent.height);
  });

  it('resolveColumnOverlaps clamps a child that extends below its parent', () => {
    const cards = [
      { key: 'A#0#0', fullPath: 'A', levelIndex: 0, startSentence: 1, top: 100, height: 80 },
      {
        key: 'A > B#1#0',
        fullPath: 'A > B',
        levelIndex: 1,
        startSentence: 1,
        top: 100,
        height: 160,
      },
    ];
    const [, child] = resolveColumnOverlaps(cards);
    expect(child).toMatchObject({ top: 100, height: 80 });
  });

  it('patchTopicCardsFromSummaryMetrics keeps children inside their parents', () => {
    const topics = [
      { name: 'A', sentences: [1, 2] },
      { name: 'A > B', sentences: [1, 2] },
    ];
    const cards = buildTopicCards(topics, 1, new Map());
    const summaryCards = [
      { key: 'A#0#0', path: 'A', startSentence: 1 },
      { key: 'A > B#1#0', path: 'A > B', startSentence: 1 },
    ];
    const metrics = new Map([
      ['A#0#0', { top: 100, height: 80 }],
      ['A > B#1#0', { top: 100, height: 200 }],
    ]);
    const patched = patchTopicCardsFromSummaryMetrics(cards, summaryCards, metrics);
    const child = patched.find((c) => c.fullPath === 'A > B');
    expect(child).toMatchObject({ top: 100, height: 80 });
  });
});

describe('topic names containing #', () => {
  it.each(['C#', 'C# > Async', 'Issue #5', 'A#1#2', 'Trailing#'])(
    'recovers %s from generated topic and summary card keys',
    (name) => {
      const topicCards = buildTopicCards([{ name, sentences: [1] }], 1, new Map());
      const summaryCards = buildSummaryCards({ [name]: { level: 1 } });
      for (const card of topicCards) {
        expect(getSummaryCardKeyPath(card.key)).toBe(card.fullPath);
      }
      expect(getSummaryCardKeyPath(summaryCards[0].key)).toBe(name);
    },
  );

  it('leaves a key without a generated suffix unchanged', () => {
    expect(getSummaryCardKeyPath('Issue #5')).toBe('Issue #5');
  });

  it.each([
    ['parent from its child summary card', 'C# > Async', 1, 'C#'],
    ['child from its parent summary card', 'C#', 0, 'C# > Async'],
  ])('positions the %s', (_description, summaryPath, level, targetPath) => {
    const cards = buildTopicCards([{ name: 'C# > Async', sentences: [1, 2] }], 1, new Map());
    const summaryCards = buildSummaryCards({
      [summaryPath]: { level, source_sentences: [1, 2] },
    });
    const metrics = new Map([[summaryCards[0].key, { top: 300, height: 120 }]]);

    const patched = patchTopicCardsFromSummaryMetrics(cards, summaryCards, metrics);

    expect(patched.find((c) => c.fullPath === targetPath)).toMatchObject({
      top: 300,
      height: 120,
    });
  });
});
