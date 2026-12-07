// @vitest-environment happy-dom
import React, { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUERY_STATUS, useTopicQueryRanking } from './useTopicQueryRanking.js';
import CanvasQueryHistogram from '../components/CanvasQueryHistogram.jsx';

const topics = [
  { name: 'Cats', sentences: [1] },
  { name: 'Dogs', sentences: [2] },
];
const sentences = ['Cats purr.', 'Dogs bark.'];

let root;
let container;
let latest;

function Harness({ recordSource }) {
  const value = useTopicQueryRanking({ recordSource, topics, sentences, title: 'Pets' });
  useEffect(() => {
    latest = value;
  });
  return null;
}

const answers = (questions, relevant) =>
  Object.fromEntries(
    Object.keys(questions).map((id) => [
      id,
      { choice: 'relevant', probabilities: { relevant, unrelated: 1 - relevant } },
    ]),
  );

function makeSource(overrides = {}) {
  return {
    getCanvasQueryConfig: vi.fn(async () => ({ ok: true, mode: 'decision' })),
    decideCanvasQuery: vi.fn(async ({ questions }) => ({
      ok: true,
      answers: answers(questions, 0.8),
    })),
    cancelCanvasQuery: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

beforeEach(() => {
  container = document.createElement('div');
  root = createRoot(container);
  latest = null;
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe('useTopicQueryRanking', () => {
  it('ranks every passage against the query', async () => {
    const source = makeSource();
    await act(async () => root.render(<Harness recordSource={source} />));
    await act(async () => latest.run('cats'));
    expect(latest.status).toBe(QUERY_STATUS.DONE);
    expect([...latest.scores.values()]).toEqual([0.8, 0.8]);
    const request = source.decideCanvasQuery.mock.calls[0][0];
    expect(request.state.user_query).toBe('cats');
    expect(request.state.article_title).toBe('Pets');
    expect(typeof request.queryId).toBe('string');
  });

  it('reports a missing decision provider as an error, not as scores', async () => {
    const source = makeSource({ getCanvasQueryConfig: vi.fn(async () => ({ mode: 'llm' })) });
    await act(async () => root.render(<Harness recordSource={source} />));
    await act(async () => latest.run('cats'));
    expect(latest.status).toBe(QUERY_STATUS.ERROR);
    expect(latest.error).toMatch(/decision provider/);
    expect(latest.scores.size).toBe(0);
    expect(source.decideCanvasQuery).not.toHaveBeenCalled();
  });

  it('surfaces a failed request', async () => {
    const source = makeSource({
      decideCanvasQuery: vi.fn(async () => ({ ok: false, error: 'HTTP 500' })),
    });
    await act(async () => root.render(<Harness recordSource={source} />));
    await act(async () => latest.run('cats'));
    expect(latest.status).toBe(QUERY_STATUS.ERROR);
    expect(latest.error).toBe('HTTP 500');
  });

  it('stops a running query and cancels it in the worker', async () => {
    let release;
    const source = makeSource({
      decideCanvasQuery: vi.fn(
        ({ questions }) =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, answers: answers(questions, 0.5) });
          }),
      ),
    });
    await act(async () => root.render(<Harness recordSource={source} />));
    let pending;
    await act(async () => {
      pending = latest.run('cats');
    });
    expect(latest.status).toBe(QUERY_STATUS.RUNNING);
    await act(async () => latest.stop());
    expect(latest.status).toBe(QUERY_STATUS.STOPPED);
    const { queryId } = source.decideCanvasQuery.mock.calls[0][0];
    expect(source.cancelCanvasQuery).toHaveBeenCalledWith(queryId);
    await act(async () => {
      release();
      await pending;
    });
    expect(latest.status).toBe(QUERY_STATUS.STOPPED);
  });
});

describe('CanvasQueryHistogram', () => {
  it('draws one bar per measured passage, sized by relevance', async () => {
    const passages = [
      {
        key: 'Cats#0',
        path: 'Cats',
        displayName: 'Cats',
        sentenceNumbers: [1],
        startSentence: 1,
        endSentence: 1,
      },
      {
        key: 'Dogs#0',
        path: 'Dogs',
        displayName: 'Dogs',
        sentenceNumbers: [2],
        startSentence: 2,
        endSentence: 2,
      },
    ];
    const onSelect = vi.fn();
    await act(async () =>
      root.render(
        <CanvasQueryHistogram
          passages={passages}
          scores={new Map([['Cats#0', 0.9]])}
          sentenceMetrics={
            new Map([
              [1, { top: 0, bottom: 20 }],
              [2, { top: 30, bottom: 50 }],
            ])
          }
          width={300}
          onEnter={vi.fn()}
          onLeave={vi.fn()}
          onSelect={onSelect}
        />,
      ),
    );
    const rows = container.querySelectorAll('.canvas-query-histogram__row');
    expect(rows).toHaveLength(2);
    expect(rows[0].className).toContain('is-match');
    expect(rows[0].style.getPropertyValue('--canvas-query-fill')).toBe('90%');
    expect(rows[0].textContent).toContain('90%');
    expect(rows[1].className).toContain('is-pending');
    await act(async () => rows[0].click());
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ key: 'Cats#0', top: 0 }));
  });
});
