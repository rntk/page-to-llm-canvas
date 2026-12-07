import { describe, expect, it, vi } from 'vitest';
import {
  buildTopicQueryPassages,
  rankTopicPassages,
  readRelevantProbability,
} from './topicQueryRanking.js';
import { QUERY_CHOICES, buildTopicQueryState, relevanceBand } from './topicQueryPrompts.js';
import { layoutQueryBars } from '../../domain/queryHistogram.js';
import { decisionRequestFits } from '../llm/decisionClient.js';

const answer = (relevant) => ({
  choice: relevant >= 0.5 ? 'relevant' : 'unrelated',
  probabilities: { relevant, unrelated: 1 - relevant },
});

const sentences = ['Cats purr.', 'Cats sleep.', 'Dogs bark.', 'Cats hunt.'];
const topics = [
  { name: 'Animals > Cats', sentences: [1, 2, 4] },
  { name: 'Animals > Dogs', sentences: [3] },
];

describe('buildTopicQueryPassages', () => {
  it('splits topics into chronological contiguous runs', () => {
    const passages = buildTopicQueryPassages(topics, sentences);
    expect(passages.map((p) => [p.id, p.key, p.text, p.displayName])).toEqual([
      ['p1', 'Animals > Cats#0', 'Cats purr. Cats sleep.', 'Cats'],
      ['p2', 'Animals > Dogs#0', 'Dogs bark.', 'Dogs'],
      ['p3', 'Animals > Cats#1', 'Cats hunt.', 'Cats'],
    ]);
    expect(passages[0]).toMatchObject({ startSentence: 1, endSentence: 2 });
  });

  it('skips topics without text', () => {
    expect(buildTopicQueryPassages([{ name: 'A', sentences: [9] }], sentences)).toEqual([]);
    expect(buildTopicQueryPassages(null, sentences)).toEqual([]);
  });
});

describe('readRelevantProbability', () => {
  it('reads P(relevant) and rejects invalid answers instead of reading them as no', () => {
    expect(readRelevantProbability({ answers: { p1: answer(0.8) } }, 'p1')).toBeCloseTo(0.8);
    expect(() => readRelevantProbability({ answers: {} }, 'p1')).toThrow(/p1/);
    expect(() =>
      readRelevantProbability(
        { answers: { p1: { choice: 'relevant', probabilities: { relevant: 0.9 } } } },
        'p1',
      ),
    ).toThrow();
  });
});

describe('rankTopicPassages', () => {
  const passages = buildTopicQueryPassages(topics, sentences);

  it('asks one choice question per passage over the shared query state', async () => {
    const decide = vi.fn(async (state, questions) => ({
      answers: Object.fromEntries(Object.keys(questions).map((id, i) => [id, answer(i / 4)])),
    }));
    const onProgress = vi.fn();
    const scores = await rankTopicPassages({
      decide,
      query: ' cats ',
      title: 'Pets',
      passages,
      passagesPerRequest: 2,
      onProgress,
    });
    expect(decide).toHaveBeenCalledTimes(2);
    const [state, questions] = decide.mock.calls[0];
    expect(state).toEqual(buildTopicQueryState('cats', 'Pets'));
    expect(questions.p1).toMatchObject({ type: 'choice', criteria: QUERY_CHOICES });
    expect(questions.p1.instructions).toContain('Cats purr. Cats sleep.');
    // The generated topic name never reaches the model.
    expect(questions.p1.instructions).not.toContain('Animals');
    expect(questions.p1.instructions).not.toContain('Topic:');
    expect([...scores]).toEqual([
      ['Animals > Cats#0', 0],
      ['Animals > Dogs#0', 0.25],
      ['Animals > Cats#1', 0],
    ]);
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress.mock.calls[0][0].size).toBe(2);
  });

  it('splits requests that do not fit the context window', async () => {
    const decide = vi.fn(async (_state, questions) => ({
      answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answer(0.9)])),
    }));
    // Smallest window that fits a request of one question.
    let window = 300;
    const one = { p1: { type: 'choice', instructions: 'x'.repeat(200), criteria: QUERY_CHOICES } };
    while (!decisionRequestFits(buildTopicQueryState('cats'), one, window)) window += 50;
    await rankTopicPassages({ decide, query: 'cats', passages, contextWindowTokens: window });
    expect(decide.mock.calls.length).toBeGreaterThan(1);
    for (const [state, questions] of decide.mock.calls) {
      expect(decisionRequestFits(state, questions, window)).toBe(true);
    }
  });

  it('publishes completed sub-requests of a split batch before a later one fails', async () => {
    let calls = 0;
    const decide = vi.fn(async (_state, questions) => {
      calls += 1;
      if (calls > 1) throw new Error('down');
      return { answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answer(0.9)])) };
    });
    let window = 300;
    const one = { p1: { type: 'choice', instructions: 'x'.repeat(200), criteria: QUERY_CHOICES } };
    while (!decisionRequestFits(buildTopicQueryState('cats'), one, window)) window += 50;
    const onProgress = vi.fn();
    await expect(
      rankTopicPassages({ decide, query: 'cats', passages, contextWindowTokens: window, onProgress }),
    ).rejects.toThrow('down');
    expect(onProgress).toHaveBeenCalledTimes(1);
    expect(onProgress.mock.calls[0][0].size).toBeGreaterThan(0);
  });

  it('propagates request failures and requires a query', async () => {
    const decide = vi.fn(async () => {
      throw new Error('down');
    });
    await expect(rankTopicPassages({ decide, query: 'cats', passages })).rejects.toThrow('down');
    await expect(rankTopicPassages({ decide, query: ' ', passages })).rejects.toThrow(/query/);
  });

  it('stops when aborted', async () => {
    const controller = new AbortController();
    const decide = vi.fn(async (_state, questions) => {
      controller.abort();
      return { answers: Object.fromEntries(Object.keys(questions).map((id) => [id, answer(1)])) };
    });
    await expect(
      rankTopicPassages({
        decide,
        query: 'cats',
        passages,
        passagesPerRequest: 1,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(decide).toHaveBeenCalledTimes(1);
  });
});

describe('relevanceBand and layoutQueryBars', () => {
  it('bands probabilities by the thresholds', () => {
    expect(relevanceBand(0.9)).toBe('match');
    expect(relevanceBand(0.5)).toBe('unsettled');
    expect(relevanceBand(0.1)).toBe('unrelated');
  });

  it('spans each bar over its measured sentences', () => {
    const metrics = new Map([
      [1, { top: 10, bottom: 20 }],
      [2, { top: 20, bottom: 40 }],
      [3, { top: 41, bottom: 42 }],
    ]);
    const bars = layoutQueryBars(buildTopicQueryPassages(topics, sentences), metrics);
    expect(bars.map((b) => [b.key, b.top, b.height])).toEqual([
      ['Animals > Cats#0', 10, 30],
      ['Animals > Dogs#0', 41, 4],
    ]);
  });
});

describe('layoutQueryBars collisions', () => {
  const passage = (key, sentenceNumbers) => ({ key, sentenceNumbers });

  it('splits a shared line evenly among its passages', () => {
    const metrics = new Map([
      [1, { top: 0, bottom: 30 }],
      [2, { top: 0, bottom: 30 }],
      [3, { top: 0, bottom: 30 }],
    ]);
    const bars = layoutQueryBars(
      [passage('a', [1]), passage('b', [2]), passage('c', [3])],
      metrics,
    );
    expect(bars.map((b) => [b.key, b.top, b.height])).toEqual([
      ['a', 0, 10],
      ['b', 10, 10],
      ['c', 20, 10],
    ]);
  });

  it('divides a partial overlap at its midpoint', () => {
    const metrics = new Map([
      [1, { top: 0, bottom: 100 }],
      [2, { top: 80, bottom: 120 }],
    ]);
    const bars = layoutQueryBars([passage('a', [1]), passage('b', [2])], metrics);
    expect(bars.map((b) => [b.key, b.top, b.height])).toEqual([
      ['a', 0, 90],
      ['b', 90, 30],
    ]);
  });
});
