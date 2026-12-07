import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildTopicQueryPassages,
  rankTopicPassages,
} from '../../core/canvasQuery/topicQueryRanking.js';
import { createTurnId } from '../../chat/turnCancellation.js';

export const QUERY_STATUS = Object.freeze({
  IDLE: 'idle',
  RUNNING: 'running',
  DONE: 'done',
  ERROR: 'error',
  STOPPED: 'stopped',
});

const IDLE_STATE = Object.freeze({
  query: '',
  status: QUERY_STATUS.IDLE,
  scores: new Map(),
  error: '',
});

const NO_PROVIDER =
  'Query mode needs a decision provider. Select one for the page scan or topic splitting in Options.';

/**
 * Ranks the record's topic passages against a user query through the worker's
 * decision provider. Starting a new query or unmounting stops the previous one.
 * @param {object} params
 * @param {object} params.recordSource Needs `getCanvasQueryConfig`, `decideCanvasQuery`,
 *   and `cancelCanvasQuery`.
 * @param {Array} params.topics Record topics.
 * @param {string[]} params.sentences Record sentences.
 * @param {string} [params.title] Article title.
 */
export function useTopicQueryRanking({ recordSource, topics, sentences, title }) {
  const passages = useMemo(() => buildTopicQueryPassages(topics, sentences), [topics, sentences]);
  const [state, setState] = useState(IDLE_STATE);
  const runRef = useRef(null);

  const stop = useCallback(() => {
    const run = runRef.current;
    if (!run) return;
    runRef.current = null;
    run.controller.abort();
    Promise.resolve(recordSource?.cancelCanvasQuery?.(run.queryId)).catch(() => {});
    setState((current) =>
      current.status === QUERY_STATUS.RUNNING
        ? { ...current, status: QUERY_STATUS.STOPPED }
        : current,
    );
  }, [recordSource]);

  const run = useCallback(
    async (rawQuery) => {
      const query = String(rawQuery || '').trim();
      stop();
      if (!query) {
        setState(IDLE_STATE);
        return;
      }
      const controller = new AbortController();
      const current = { controller, queryId: createTurnId() };
      runRef.current = current;
      const isCurrent = () => runRef.current === current;
      setState({ query, status: QUERY_STATUS.RUNNING, scores: new Map(), error: '' });
      try {
        if (typeof recordSource?.decideCanvasQuery !== 'function') throw new Error(NO_PROVIDER);
        const config = await recordSource.getCanvasQueryConfig?.();
        if (config?.mode !== 'decision') throw new Error(NO_PROVIDER);
        const scores = await rankTopicPassages({
          query,
          title,
          passages,
          contextWindowTokens: config.contextWindowTokens,
          signal: controller.signal,
          decide: async (requestState, questions) => {
            const response = await recordSource.decideCanvasQuery({
              state: requestState,
              questions,
              queryId: current.queryId,
            });
            if (!response?.ok) throw new Error(response?.error || 'The ranking request failed');
            return response;
          },
          onProgress: (partial) => {
            if (isCurrent()) setState((prev) => ({ ...prev, scores: partial }));
          },
        });
        if (!isCurrent()) return;
        runRef.current = null;
        setState({ query, status: QUERY_STATUS.DONE, scores, error: '' });
      } catch (error) {
        if (!isCurrent() || controller.signal.aborted) return;
        runRef.current = null;
        setState((prev) => ({
          ...prev,
          status: QUERY_STATUS.ERROR,
          error: String(error?.message || error || 'Ranking failed'),
        }));
      }
    },
    [passages, recordSource, stop, title],
  );

  const clear = useCallback(() => {
    stop();
    setState(IDLE_STATE);
  }, [stop]);

  useEffect(() => () => stop(), [stop]);

  return { ...state, passages, run, stop, clear };
}
