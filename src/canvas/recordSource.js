import { browserRuntimeMessenger } from '../utils/runtimeMessages.js';
import { subscribeLocalChanges } from '../shared/runtime/localStore.js';
import { MSG } from '../shared/runtime/messages.js';
import {
  recordMetaStorageKey,
  recordContentStorageKey,
  recordSummaryOutputStorageKey,
  recordDiagnosticsStorageKey,
} from '../core/storage/keys.js';

// Use the canonical key helpers: record segments containing `:` need percent encoding.
function recordViewDocumentKeys(key) {
  return [
    recordMetaStorageKey(key),
    recordContentStorageKey(key),
    recordSummaryOutputStorageKey(key),
    recordDiagnosticsStorageKey(key),
  ];
}

export const browserRecordSource = Object.freeze({
  fetch(key) {
    return browserRuntimeMessenger.send({ type: MSG.getRecordView, key });
  },
  subscribe(key, onChange) {
    return subscribeLocalChanges(recordViewDocumentKeys(key), onChange);
  },
  /**
   * Starts the worker-side Resplit of one topic card.
   * @param {string} key Record key.
   * @param {{path: string, startSentence: number, endSentence: number,
   *   splittingInstructions?: string, summaryInstructions?: string}} target
   */
  resplitTopic(key, target) {
    return browserRuntimeMessenger.send({ type: MSG.resplitTopic, key, ...target });
  },
  /**
   * Starts or resumes the worker-side summary tree build.
   * @param {string} key Record key.
   * @param {{fresh?: boolean}} [options] `fresh` rebuilds instead of resuming.
   */
  buildSummaryTree(key, { fresh = false } = {}) {
    return browserRuntimeMessenger.send({ type: MSG.buildSummaryTree, key, fresh });
  },
  /**
   * Stops a running summary tree build.
   * @param {string} key Record key.
   */
  stopSummaryTree(key) {
    return browserRuntimeMessenger.send({ type: MSG.stopSummaryTree, key });
  },
  /** Whether query mode has a decision provider, and its context window. */
  getCanvasQueryConfig() {
    return browserRuntimeMessenger.send({ type: MSG.getCanvasQueryConfig });
  },
  /**
   * One typed-question request of a query ranking, answered in the worker.
   * @param {{state: object, questions: Record<string, object>, queryId: string}} request
   */
  decideCanvasQuery({ state, questions, queryId }) {
    return browserRuntimeMessenger.send({ type: MSG.canvasQueryDecide, state, questions, queryId });
  },
  /**
   * Aborts the in-flight requests of one query ranking.
   * @param {string} queryId
   */
  cancelCanvasQuery(queryId) {
    return browserRuntimeMessenger.send({ type: MSG.cancelCanvasQuery, queryId });
  },
});
