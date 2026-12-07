import { choice, decisionRequestFits } from '../llm/decisionClient.js';
import { fitTextToChars } from '../pipeline/textFit.js';
import {
  splitSentenceRuns,
  splitTopicPath,
  getTopicSentenceNumbers,
} from '../../domain/topicDomain.js';
import { formatTopicPath } from '../../shared/runtime/topicPath.js';
import {
  QUERY_CHOICES,
  QUERY_RELEVANT_OPTION,
  buildTopicQueryState,
  topicQueryQuestion,
} from './topicQueryPrompts.js';

// Questions per request; each request is split further until it fits.
export const PASSAGES_PER_REQUEST = 16;
// Long passages keep their head and tail.
export const MAX_PASSAGE_CHARS = 6000;
const MIN_PASSAGE_CHARS_WHEN_SHRINKING = 200;

/**
 * @typedef {object} TopicQueryPassage
 * @property {string} id Question id.
 * @property {string} key Stable `${path}#${runIndex}` key.
 * @property {string} path Topic path (`A > B`).
 * @property {string} displayName Last path segment.
 * @property {number[]} sentenceNumbers 1-based, contiguous.
 * @property {number} startSentence
 * @property {number} endSentence
 * @property {string} text
 */

/**
 * One passage per contiguous sentence run of each topic, in source order, so
 * the histogram follows the chronological canvas cards.
 * @param {Array<{name: string, sentences: number[]}>} topics
 * @param {string[]} sentences Record sentences; sentence N is `sentences[N - 1]`.
 * @returns {TopicQueryPassage[]}
 */
export function buildTopicQueryPassages(topics, sentences) {
  if (!Array.isArray(topics) || !Array.isArray(sentences)) return [];
  const passages = [];
  for (const topic of topics) {
    const parts = splitTopicPath(topic?.name);
    if (!parts.length) continue;
    const path = formatTopicPath(parts);
    splitSentenceRuns(getTopicSentenceNumbers(topic)).forEach((run, runIndex) => {
      const text = run
        .map((number) => String(sentences[number - 1] ?? '').trim())
        .filter(Boolean)
        .join(' ');
      if (!text) return;
      passages.push({
        key: `${path}#${runIndex}`,
        path,
        displayName: parts[parts.length - 1],
        sentenceNumbers: run,
        startSentence: run[0],
        endSentence: run[run.length - 1],
        text,
      });
    });
  }
  passages.sort((a, b) => a.startSentence - b.startSentence || a.path.localeCompare(b.path));
  return passages.map((passage, index) => ({ ...passage, id: `p${index + 1}` }));
}

/**
 * P(relevant) of one answer. An invalid or missing answer throws: it must
 * never read as "unrelated".
 * @param {{answers: object}} response
 * @param {string} id
 * @returns {number}
 */
export function readRelevantProbability(response, id) {
  const answer = response?.answers?.[id];
  const values = Object.keys(QUERY_CHOICES).map((name) => answer?.probabilities?.[name]);
  if (
    !Object.hasOwn(QUERY_CHOICES, answer?.choice) ||
    !values.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
    Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > 0.001
  ) {
    throw new Error(`invalid decision answer for passage ${id}`);
  }
  return answer.probabilities[QUERY_RELEVANT_OPTION];
}

function questionsFor(items, maxChars) {
  return Object.fromEntries(
    items.map((item) => [
      item.id,
      choice(
        topicQueryQuestion({ text:fitTextToChars(item.text, maxChars) }),
        QUERY_CHOICES,
      ),
    ]),
  );
}

/**
 * Ranks every passage against a query, one batch request at a time.
 * @param {object} options
 * @param {function(object, Record<string, object>): Promise<{answers: object}>} options.decide
 *   One typed-question request; throws on failure.
 * @param {string} options.query
 * @param {string} [options.title] Article title.
 * @param {TopicQueryPassage[]} options.passages
 * @param {number} [options.contextWindowTokens] Decision provider context budget.
 * @param {number} [options.passagesPerRequest]
 * @param {AbortSignal} [options.signal]
 * @param {function(Map<string, number>): void} [options.onProgress] Receives the
 *   scores so far (passage key → P(relevant)) after each provider request.
 * @returns {Promise<Map<string, number>>} Passage key → P(relevant).
 */
export async function rankTopicPassages({
  decide,
  query,
  title,
  passages,
  contextWindowTokens,
  passagesPerRequest = PASSAGES_PER_REQUEST,
  signal,
  onProgress,
}) {
  if (typeof decide !== 'function') throw new Error('decide is required');
  if (!String(query || '').trim()) throw new Error('query is required');
  const state = buildTopicQueryState(query, title);
  const scores = new Map();

  async function decideItems(items, maxChars = MAX_PASSAGE_CHARS) {
    signal?.throwIfAborted();
    const questions = questionsFor(items, maxChars);
    if (!decisionRequestFits(state, questions, contextWindowTokens)) {
      if (items.length > 1) {
        const middle = Math.ceil(items.length / 2);
        await decideItems(items.slice(0, middle), maxChars);
        await decideItems(items.slice(middle), maxChars);
        return;
      }
      const cap = Math.floor(Math.min(maxChars, items[0].text.length) / 2);
      if (cap < MIN_PASSAGE_CHARS_WHEN_SHRINKING) {
        throw new Error('the decision context window is too small for one passage question');
      }
      await decideItems(items, cap);
      return;
    }
    const response = await decide(state, questions);
    signal?.throwIfAborted();
    // Validate the whole response before publishing any of it.
    const batch = items.map((item) => [item.key, readRelevantProbability(response, item.id)]);
    for (const [key, probability] of batch) scores.set(key, probability);
    // Publish per provider request, so a split batch keeps completed work if a later part fails.
    onProgress?.(new Map(scores));
  }

  for (let start = 0; start < passages.length; start += passagesPerRequest) {
    await decideItems(passages.slice(start, start + passagesPerRequest));
  }
  return scores;
}
