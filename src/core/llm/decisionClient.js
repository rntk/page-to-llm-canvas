// Browser counterpart of clef/llama_decisions.py. Responses retain all server fields.
import { createLogger } from '../../shared/runtime/log.js';
import { createRequestTimeoutSignal, mergeAbortSignals } from './abortSignals.js';
import { ProviderType, validateDecisionUrl } from './providers.js';
import { parseRetryAfterMs } from './clients.js';
import { estimateTokens } from './tokenEstimator.js';

const log = createLogger('Decision client');

export const GOOGLE_DECISIONS_API_URL =
  'https://generativelanguage.googleapis.com/v1beta/decisions';

const GOOGLE_CONTENT_BLOCK_TYPES = new Set(['text', 'image', 'audio', 'video', 'document']);
const GOOGLE_QUESTION_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_TEST_RE = /[\u0000-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REPLACE_RE = /[\u0000-\u001F\u007F]/g;
const NON_ASCII_SPACE_TEST_RE = /(?! )\s/;
const NON_ASCII_SPACE_REPLACE_RE = /(?! )\s/g;
const utf8Encoder = new TextEncoder();

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tokenCount(value) {
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Maps OpenAI-style, TypeSafe, or Google Decisions `usage` onto the metrics usage shape.
 * @param {unknown} usage Server `usage` object.
 */
function decisionUsage(usage) {
  if (!isRecord(usage)) return undefined;
  const mapped = Object.fromEntries(
    [
      // OpenAI-style names from llama.cpp; TypeSafe uses input/output_tokens; Google uses total_input/output_tokens.
      [
        'inputTokens',
        tokenCount(usage.prompt_tokens ?? usage.input_tokens ?? usage.total_input_tokens),
      ],
      [
        'outputTokens',
        tokenCount(usage.completion_tokens ?? usage.output_tokens ?? usage.total_output_tokens),
      ],
      ['totalTokens', tokenCount(usage.total_tokens)],
      ['cacheReadTokens', tokenCount(usage.prompt_tokens_details?.cached_tokens)],
    ].filter(([, value]) => value !== undefined),
  );
  return Object.keys(mapped).length ? mapped : undefined;
}

function validateQuestions(questions) {
  if (
    !isRecord(questions) ||
    !Object.keys(questions).length ||
    Object.entries(questions).some(([name, question]) => !name || !isRecord(question))
  ) {
    throw new Error('Questions must be a nonempty mapping of named question objects');
  }
}

function validateClientTimingAndTransport(timeout, transport) {
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error('Timeout must be a finite positive number of seconds');
  }
  if (typeof transport !== 'function') throw new Error('Decision transport is required');
}

/**
 * Sends one JSON POST request, preserving HTTP error status and raw body.
 * Never logs credential headers (`Authorization` or `x-goog-api-key`).
 */
async function postDecisionJson({
  url,
  headers,
  payload,
  timeout,
  signal,
  transport,
  logger,
  providerLabel,
  onSizes,
  verboseLogs = false,
}) {
  const timeoutSignal = createRequestTimeoutSignal(timeout * 1000);
  const merged = mergeAbortSignals(signal, timeoutSignal.signal);
  const requestBody = JSON.stringify(payload);
  try {
    merged.signal.throwIfAborted();
    if (verboseLogs) logger.info('request:', { endpoint: url, method: 'POST', body: payload });
    const response = await transport(url, {
      method: 'POST',
      headers,
      body: requestBody,
      signal: merged.signal,
    });
    if (!response.ok) {
      const body = await response.text();
      if (verboseLogs) {
        logger.info('raw error response:', { endpoint: url, status: response.status, body });
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (_) {
        parsed = null;
      }
      throw Object.assign(new Error(`${providerLabel} returned HTTP ${response.status}: ${body}`), {
        status: response.status,
        retryAfterMs: parseRetryAfterMs(response.headers?.get?.('Retry-After')),
        body,
        response: parsed,
      });
    }
    let result;
    try {
      result = await response.json();
    } catch (error) {
      if (merged.signal.aborted) throw error;
      throw new Error('Server returned invalid JSON');
    }
    if (verboseLogs) logger.info('raw response data:', result);
    if (!isRecord(result)) throw new Error('Server response must be a JSON object');
    // Re-serialized size; whitespace may differ from the wire body.
    onSizes?.({
      requestChars: requestBody.length,
      responseChars: JSON.stringify(result).length,
    });
    return result;
  } finally {
    timeoutSignal.dispose();
    merged.dispose();
  }
}

/**
 * Builds a choice question from named option descriptions.
 * @param {*} instructions Text, JSON, or message instructions.
 * @param {Record<string, string|object|Array|null>} criteria Choice options. A structured
 *   description (e.g. `what`, `not_for`, `examples`) separates easily confused options.
 */
export function choice(instructions, criteria) {
  if (
    !isRecord(criteria) ||
    !Object.keys(criteria).length ||
    Object.entries(criteria).some(
      ([name, value]) =>
        !name || (value !== null && typeof value !== 'string' && typeof value !== 'object'),
    )
  ) {
    throw new Error('Choice requires nonempty names with text, JSON, or null descriptions');
  }
  return { type: 'choice', instructions, criteria: { ...criteria } };
}

/**
 * Whether a decision request fits the provider's context window, counting
 * instructions, JSON framing, questions, and reserved answer space. An unknown
 * window (missing or non-positive) does not constrain the request.
 * @param {object} state
 * @param {Record<string, object>} questions
 * @param {number} [contextWindowTokens]
 * @returns {boolean}
 */
export function decisionRequestFits(state, questions, contextWindowTokens) {
  const contextTokens = Number(contextWindowTokens);
  return (
    !Number.isFinite(contextTokens) ||
    contextTokens <= 0 ||
    estimateTokens(JSON.stringify({ state, questions })) +
      256 +
      Object.keys(questions).length * 128 <=
      contextTokens
  );
}

/** Reusable, non-streaming decision client. Each request has a timeout and no retries. */
export class DecisionClient {
  /**
   * @param {object} [options] Client configuration.
   * @param {string} [options.baseUrl] Server root or URL ending in /v1.
   * @param {string} [options.model] Optional default model.
   * @param {string} [options.apiKey] Optional bearer token.
   * @param {number} [options.timeout] Timeout in seconds.
   * @param {Function} [options.transport] Injectable fetch implementation.
   * @param {{info: Function}} [options.logger] Logger for verbose raw request/response output.
   */
  constructor({
    baseUrl = 'http://localhost:8080',
    model,
    apiKey,
    timeout = 60,
    transport = (...args) => globalThis.fetch(...args),
    logger = log,
  } = {}) {
    validateDecisionUrl(baseUrl, !!apiKey);
    validateClientTimingAndTransport(timeout, transport);
    const root = baseUrl.trim().replace(/\/+$/, '');
    this.baseUrl = root.endsWith('/v1') ? root : `${root}/v1`;
    this.model = model;
    this.apiKey = apiKey;
    this.timeout = timeout;
    this.transport = transport;
    this.logger = logger;
  }

  /**
   * Answers named questions while preserving probabilities, model, and usage.
   * @param {*} state Text, JSON, or chat-message state.
   * @param {Record<string, object>} questions Nonempty mapping of question ids.
   * @param {object} [options] Per-request overrides.
   * @param {string} [options.model] Model override.
   * @param {AbortSignal} [options.signal] Caller cancellation signal.
   * @param {boolean} [options.verboseLogs] Logs the raw request and response bodies.
   * @param {function(Record<string, unknown>): void} [options.metricsCollector] Receives
   *   provider, model, request/response sizes, and token usage after a successful request.
   */
  async decide(
    state,
    questions,
    { model = this.model, signal, metricsCollector, verboseLogs = false } = {},
  ) {
    validateQuestions(questions);
    const payload = { state, questions };
    if (model != null && model !== '') payload.model = model;
    let sizes;
    const response = await this.request(
      'systemone',
      payload,
      signal,
      (value) => {
        sizes = value;
      },
      verboseLogs,
    );
    if (!isRecord(response.answers)) throw new Error("Server response has no 'answers' object");
    metricsCollector?.({
      provider: ProviderType.LLAMA_DECISION,
      model: typeof response.model === 'string' && response.model ? response.model : model,
      ...sizes,
      usage: decisionUsage(response.usage),
    });
    return response;
  }

  /**
   * Sends one JSON POST request, preserving HTTP error status and raw body.
   * @param {string} endpoint Relative API endpoint.
   * @param {object} payload Request body.
   * @param {AbortSignal} [signal] Caller cancellation signal.
   * @param {function({requestChars: number, responseChars: number}): void} [onSizes]
   *   Receives request and response sizes of a successful request.
   * @param {boolean} [verboseLogs] Logs the raw request, response, and HTTP error body.
   *   The Authorization header is never logged.
   */
  async request(endpoint, payload, signal, onSizes, verboseLogs = false) {
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return postDecisionJson({
      url: `${this.baseUrl}/${endpoint}`,
      headers,
      payload,
      timeout: this.timeout,
      signal,
      transport: this.transport,
      logger: this.logger,
      providerLabel: 'llama.cpp',
      onSizes,
      verboseLogs,
    });
  }
}

function isGoogleContentBlock(value) {
  return isRecord(value) && typeof value.type === 'string' && GOOGLE_CONTENT_BLOCK_TYPES.has(value.type);
}

function isGoogleTextBlock(value) {
  return isRecord(value) && value.type === 'text' && typeof value.text === 'string';
}

function toGoogleInput(state) {
  if (typeof state === 'string') {
    if (!state) throw new Error('Decision input cannot be empty');
    return state;
  }
  if (
    isGoogleContentBlock(state) ||
    (Array.isArray(state) && state.length > 0 && state.every(isGoogleContentBlock))
  ) {
    return state;
  }
  if (state === undefined || state === null) {
    throw new Error('Decision input cannot be empty');
  }
  return JSON.stringify(state);
}

function toGoogleInstructions(instructions) {
  if (typeof instructions === 'string') return instructions;
  if (
    isGoogleTextBlock(instructions) ||
    (Array.isArray(instructions) &&
      instructions.length > 0 &&
      instructions.every(isGoogleTextBlock))
  ) {
    return instructions;
  }
  return JSON.stringify(instructions ?? '');
}

function makeUniqueKey(base, used, maxChars, maxBytes = Infinity) {
  const clamp = (value, suffix = '') => {
    let candidate = value;
    const limitChars = Math.max(1, maxChars - suffix.length);
    if (candidate.length > limitChars) candidate = candidate.slice(0, limitChars);
    let combined = `${candidate}${suffix}`;
    while (utf8Encoder.encode(combined).length > maxBytes && candidate.length > 1) {
      candidate = candidate.slice(0, -1);
      combined = `${candidate}${suffix}`;
    }
    return combined.trimEnd();
  };
  let candidate = clamp(base);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  for (let index = 2; ; index++) {
    const withSuffix = clamp(base, `_${index}`);
    if (!used.has(withSuffix)) {
      used.add(withSuffix);
      return withSuffix;
    }
  }
}

function isValidGoogleOptionKey(key) {
  return (
    typeof key === 'string' &&
    key.length >= 1 &&
    key.length <= 128 &&
    utf8Encoder.encode(key).length <= 512 &&
    !key.startsWith(' ') &&
    !key.endsWith(' ') &&
    !CONTROL_CHAR_TEST_RE.test(key) &&
    !NON_ASCII_SPACE_TEST_RE.test(key)
  );
}

function sanitizeGoogleQuestionKey(key, used) {
  if (GOOGLE_QUESTION_KEY_RE.test(key) && !used.has(key)) {
    used.add(key);
    return key;
  }
  const base = key.replace(/[^A-Za-z0-9_-]/g, '_') || 'q';
  return makeUniqueKey(base, used, 64);
}

function sanitizeGoogleOptionKey(key, used) {
  if (isValidGoogleOptionKey(key) && !used.has(key)) {
    used.add(key);
    return key;
  }
  const cleaned = key
    .replace(CONTROL_CHAR_REPLACE_RE, ' ')
    .replace(NON_ASCII_SPACE_REPLACE_RE, ' ')
    .trim();
  return makeUniqueKey(cleaned || 'option', used, 128, 512);
}

function toGoogleQuestions(questions) {
  const wireQuestions = Object.create(null);
  const questionKeyMap = new Map();
  const optionKeyMaps = new Map();
  const usedQuestionKeys = new Set();

  for (const [originalKey, question] of Object.entries(questions)) {
    const wireKey = sanitizeGoogleQuestionKey(originalKey, usedQuestionKeys);
    if (wireKey !== originalKey) questionKeyMap.set(wireKey, originalKey);

    const wireQuestion = {
      type: question.type,
      instructions: toGoogleInstructions(question.instructions),
    };

    if (question.type === 'choice' && isRecord(question.criteria)) {
      const wireCriteria = Object.create(null);
      const optionKeyMap = new Map();
      const usedOptionKeys = new Set();
      for (const [origOptKey, description] of Object.entries(question.criteria)) {
        const wireOptKey = sanitizeGoogleOptionKey(origOptKey, usedOptionKeys);
        if (wireOptKey !== origOptKey) optionKeyMap.set(wireOptKey, origOptKey);
        wireCriteria[wireOptKey] =
          description == null
            ? ''
            : typeof description === 'string'
              ? description
              : JSON.stringify(description);
      }
      if (optionKeyMap.size) optionKeyMaps.set(originalKey, optionKeyMap);
      wireQuestion.criteria = wireCriteria;
    } else if (question.type === 'score' && Array.isArray(question.criteria)) {
      wireQuestion.criteria = question.criteria.map((item) =>
        item == null ? '' : typeof item === 'string' ? item : JSON.stringify(item),
      );
    } else if (question.criteria !== undefined) {
      wireQuestion.criteria = question.criteria;
    }

    wireQuestions[wireKey] = wireQuestion;
  }

  return { wireQuestions, questionKeyMap, optionKeyMaps };
}

function restoreGoogleAnswers(response, questionKeyMap, optionKeyMaps) {
  if (!questionKeyMap.size && !optionKeyMaps.size) return response;
  const restoredAnswers = Object.create(null);
  for (const [wireKey, rawAnswer] of Object.entries(response.answers)) {
    const originalKey = questionKeyMap.get(wireKey) ?? wireKey;
    const optionMap = optionKeyMaps.get(originalKey);
    if (!optionMap || !isRecord(rawAnswer)) {
      restoredAnswers[originalKey] = rawAnswer;
      continue;
    }
    const nextAnswer = { ...rawAnswer };
    if (typeof rawAnswer.choice === 'string' && optionMap.has(rawAnswer.choice)) {
      nextAnswer.choice = optionMap.get(rawAnswer.choice);
    }
    if (isRecord(rawAnswer.probabilities)) {
      const restoredProbs = Object.create(null);
      for (const [wireOpt, prob] of Object.entries(rawAnswer.probabilities)) {
        restoredProbs[optionMap.get(wireOpt) ?? wireOpt] = prob;
      }
      nextAnswer.probabilities = restoredProbs;
    }
    restoredAnswers[originalKey] = nextAnswer;
  }
  return { ...response, answers: restoredAnswers };
}

/**
 * Client for the Google Gemini Developer Decisions API (`v1beta/decisions`).
 * Translates internal `{ state, questions }` calls into `{ model, input, questions }`
 * requests authenticated with `x-goog-api-key`.
 */
export class GoogleDecisionClient {
  /**
   * @param {object} options Client configuration.
   * @param {string} options.apiKey Gemini Developer API key (`x-goog-api-key`).
   * @param {string} [options.model] Default Gemini Decision model ID.
   * @param {string} [options.baseUrl] Endpoint or root URL.
   * @param {number} [options.timeout] Timeout in seconds.
   * @param {Function} [options.transport] Injectable fetch implementation.
   * @param {{info: Function}} [options.logger] Logger for verbose raw request/response output.
   */
  constructor({
    apiKey,
    model = 'gemini-decision-2',
    baseUrl = GOOGLE_DECISIONS_API_URL,
    timeout = 60,
    transport = (...args) => globalThis.fetch(...args),
    logger = log,
  } = {}) {
    const trimmedApiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!trimmedApiKey) throw new Error('Google Decisions API requires an API key');
    validateDecisionUrl(baseUrl, true);
    validateClientTimingAndTransport(timeout, transport);
    const root = baseUrl.trim().replace(/\/+$/, '');
    this.endpointUrl = root.endsWith('/decisions')
      ? root
      : root.endsWith('/v1beta')
        ? `${root}/decisions`
        : `${root}/v1beta/decisions`;
    this.apiKey = trimmedApiKey;
    this.model = model;
    this.timeout = timeout;
    this.transport = transport;
    this.logger = logger;
  }

  /**
   * Answers named questions while preserving probabilities, usage, and any server fields.
   * @param {*} state Text, JSON, or Google multimodal Content block(s).
   * @param {Record<string, object>} questions Nonempty mapping of question ids.
   * @param {object} [options] Per-request overrides.
   * @param {string} [options.model] Model override.
   * @param {AbortSignal} [options.signal] Caller cancellation signal.
   * @param {boolean} [options.verboseLogs] Logs the raw request and response bodies.
   * @param {function(Record<string, unknown>): void} [options.metricsCollector] Receives
   *   provider, model, request/response sizes, and token usage after a successful request.
   */
  async decide(
    state,
    questions,
    { model = this.model, signal, metricsCollector, verboseLogs = false } = {},
  ) {
    validateQuestions(questions);
    const effectiveModel = typeof model === 'string' ? model.trim() : '';
    if (!effectiveModel) throw new Error('Google Decisions API requires a model');

    const input = toGoogleInput(state);
    const { wireQuestions, questionKeyMap, optionKeyMaps } = toGoogleQuestions(questions);
    const payload = { model: effectiveModel, input, questions: wireQuestions };

    let sizes;
    const rawResponse = await postDecisionJson({
      url: this.endpointUrl,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      payload,
      timeout: this.timeout,
      signal,
      transport: this.transport,
      logger: this.logger,
      providerLabel: 'Google Decisions API',
      onSizes: (value) => {
        sizes = value;
      },
      verboseLogs,
    });
    if (!isRecord(rawResponse.answers)) throw new Error("Server response has no 'answers' object");
    const response = restoreGoogleAnswers(rawResponse, questionKeyMap, optionKeyMaps);
    metricsCollector?.({
      provider: ProviderType.GOOGLE_DECISION,
      model: typeof response.model === 'string' && response.model ? response.model : effectiveModel,
      ...sizes,
      usage: decisionUsage(response.usage),
    });
    return response;
  }
}

/**
 * Instantiates the appropriate decision client for a stored provider entry.
 * @param {object} provider Provider configuration.
 * @param {object} [options] Optional client overrides (timeout, transport, logger).
 * @returns {DecisionClient | GoogleDecisionClient}
 */
export function createDecisionClient(provider, options = {}) {
  if (!isRecord(provider)) throw new Error('Decision provider is required');
  switch (provider.type) {
    case ProviderType.GOOGLE_DECISION:
      return new GoogleDecisionClient({
        apiKey: provider.token,
        model: provider.model,
        ...options,
        baseUrl: GOOGLE_DECISIONS_API_URL,
      });
    case ProviderType.LLAMA_DECISION:
    case undefined:
      return new DecisionClient({
        baseUrl: provider.url,
        apiKey: provider.token,
        model: provider.model,
        ...options,
      });
    default:
      throw new Error(`Unsupported decision provider type: ${provider.type}`);
  }
}
