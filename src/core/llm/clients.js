// Clients accept one internal message/tool shape and serialize it to each
// provider's wire format. Provider quirks are tolerated only when parsing HTTP
// responses; outbound converters expect only the internal shape.
// `finishReason` uses the vocabulary in completionStatus.js. The caller's
// signal combines cancellation and the configured timeout.

import { ProviderType, ServiceTier } from './providers.js';
import {
  isTruncatedFinish,
  normalizeFinishReason,
  TRUNCATED_RESPONSE_ERROR,
} from './completionStatus.js';
import { resolveMaxOutputTokens } from './outputBudget.js';
import { createLogger } from '../../shared/runtime/log.js';
import { PROMPT_DELIMITER } from '../promptDelimiters.js';

const log = createLogger('LLM client');

const THINK_TAG_RE = /<think\b[^>]*>[\s\S]*?<\/think>/gi;
const THINK_TAG_CAPTURE_RE = /<think\b[^>]*>([\s\S]*?)<\/think>/gi;
const OPENAI_PROMPT_CACHE_KEY = 'pagetollm-canvas';
const ANTHROPIC_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' });
const ANTHROPIC_CACHE_PREFIX_MARKER = PROMPT_DELIMITER.boundaryMarker;

/** @enum {string} */
const ReasoningContentMode = Object.freeze({
  ALWAYS: 'always',
  TOOLS_ONLY: 'tools-only',
  NEVER: 'never',
});

/** @param {string} text */
export function stripThink(text) {
  return text.replace(THINK_TAG_RE, '').trim();
}

// OpenAI-compatible responses carry tool arguments as JSON strings.
function parseToolArguments(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') {
    throw new Error('Tool-call arguments must be a JSON object');
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`Invalid tool-call arguments JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool-call arguments must decode to a JSON object');
  }
  return parsed;
}

// Normalize provider tool calls to the internal `{id, name, arguments}` shape.
function normalizeToolCalls(rawToolCalls) {
  if (!Array.isArray(rawToolCalls)) return [];
  return rawToolCalls.map((rawCall) => {
    const call = rawCall && typeof rawCall === 'object' ? rawCall : {};
    const fn = call.function && typeof call.function === 'object' ? call.function : call;
    return {
      id:
        typeof call.id === 'string'
          ? call.id
          : typeof call.call_id === 'string'
            ? call.call_id
            : null,
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: parseToolArguments(fn.arguments),
    };
  });
}

function responseTextAndReasoning(message) {
  const rawContent = typeof message?.content === 'string' ? message.content : '';
  const reasoningParts = [];
  for (const key of ['reasoning', 'reasoning_content', 'thinking']) {
    const value = message?.[key];
    if (typeof value === 'string' && value.trim()) reasoningParts.push(value.trim());
  }
  for (const match of rawContent.matchAll(THINK_TAG_CAPTURE_RE)) {
    if (match[1]?.trim()) reasoningParts.push(match[1].trim());
  }
  return {
    content: stripThink(rawContent),
    reasoning: reasoningParts.join('\n\n').trim() || undefined,
  };
}

// Convert an internal tool to OpenAI's function-tool wire format.
function toProviderTool(tool) {
  return {
    type: 'function',
    function: {
      name: tool?.name || '',
      description: tool?.description || '',
      parameters: tool?.parameters || { type: 'object', properties: {} },
    },
  };
}

// DeepSeek tool follow-ups require echoed reasoning_content; tool-less
// requests can omit it (https://api-docs.deepseek.com/guides/thinking_mode).
function toProviderMessage(message, { includeReasoningContent = true } = {}) {
  const output = {
    role: message?.role || 'user',
    content: typeof message?.content === 'string' ? message.content : '',
  };
  const toolCallId = message?.toolCallId;
  if (output.role === 'tool' && toolCallId) output.tool_call_id = toolCallId;
  const reasoning = message?.reasoning;
  if (includeReasoningContent && typeof reasoning === 'string' && reasoning) {
    output.reasoning_content = reasoning;
  }
  const toolCalls = message?.toolCalls;
  if (Array.isArray(toolCalls) && toolCalls.length) {
    output.tool_calls = toolCalls.map((toolCall) => ({
      id: toolCall?.id || undefined,
      type: 'function',
      function: {
        name: toolCall?.name || '',
        arguments: JSON.stringify(toolCall?.arguments || {}),
      },
    }));
  }
  return output;
}

/**
 * Builds the chat-completions URL from a host, host + `/v1`, or full
 * `/chat/completions` base.
 * @param {string} base
 */
export function buildChatCompletionsUrl(base) {
  const trimmed = String(base || '')
    .trim()
    .replace(/\/+$/, '');
  if (!trimmed) throw new Error('Provider URL is required');
  if (/\/chat\/completions$/.test(trimmed)) return trimmed;
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

function isLocalhostUrl(url) {
  try {
    const parsed = new URL(url);
    return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch (_) {
    return false;
  }
}

function assertSafeTokenTransport(endpoint, apiKey) {
  if (!apiKey) return;
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch (_) {
    throw new Error('Provider URL must be a valid URL when a token is configured');
  }
  if (parsed.protocol === 'https:' || isLocalhostUrl(endpoint)) return;
  throw new Error('Refusing to send an API token to a non-HTTPS provider URL');
}

async function readErrorText(res) {
  const txt = await res.text().catch(() => '');
  return `LLM HTTP ${res.status}: ${txt.slice(0, 300)}`;
}

async function postJson(fetchImpl, endpoint, headers, body, signal) {
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const error = new Error(await readErrorText(response));
    error.status = response.status;
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('Retry-After'));
    if (Number.isFinite(retryAfterMs)) error.retryAfterMs = retryAfterMs;
    throw error;
  }
  return response.json();
}

/**
 * Parses a `Retry-After` value (integer seconds or HTTP-date) into ms;
 * undefined when absent or unparseable. A past date floors at 0.
 * @param {string | null | undefined} headerValue
 * @returns {number | undefined}
 */
export function parseRetryAfterMs(headerValue) {
  if (!headerValue) return undefined;
  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(dateMs - Date.now(), 0);
  }
  return undefined;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function roundedPercent(part, total) {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return undefined;
  return Math.round((part / total) * 1000) / 10;
}

/**
 * Normalizes usage from OpenAI-compatible APIs, DeepSeek, Anthropic, and
 * llama.cpp. Unreported fields stay absent so callers can tell zero from
 * unknown. `inputTokens` includes cached and cache-creation tokens (Anthropic
 * reports them separately; OpenAI-compatible APIs fold them into `prompt_tokens`).
 *
 * @param {string} provider
 * @param {unknown} data
 * @returns {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   totalTokens: number,
 *   reasoningTokens: number,
 *   cacheReadTokens: number,
 *   cacheWriteTokens: number,
 *   cacheMissTokens: number
 * } | undefined}
 */
export function extractLlmUsage(provider, data) {
  const response = data && typeof data === 'object' ? data : {};
  const usage = response?.usage && typeof response.usage === 'object' ? response.usage : {};
  const promptTokens = finiteNumber(usage.prompt_tokens);
  const anthropicInputTokens = finiteNumber(usage.input_tokens);
  const outputTokens = finiteNumber(usage.completion_tokens ?? usage.output_tokens);
  const reportedTotalTokens = finiteNumber(usage.total_tokens);
  const reasoningTokens = finiteNumber(
    usage.completion_tokens_details?.reasoning_tokens ??
      usage.output_tokens_details?.reasoning_tokens ??
      usage.output_tokens_details?.thinking_tokens,
  );
  const openAiCachedTokens = finiteNumber(
    usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens,
  );
  const openAiCacheWriteTokens = finiteNumber(
    usage.prompt_tokens_details?.cache_write_tokens ??
      usage.input_tokens_details?.cache_write_tokens,
  );
  const deepSeekHitTokens = finiteNumber(usage.prompt_cache_hit_tokens);
  const deepSeekMissTokens = finiteNumber(usage.prompt_cache_miss_tokens);
  const anthropicCacheReadTokens = finiteNumber(usage.cache_read_input_tokens);
  const anthropicCacheCreationTokens = finiteNumber(usage.cache_creation_input_tokens);
  const llamaCacheTokens = finiteNumber(response?.timings?.cache_n);
  const llamaPromptEvalTokens = finiteNumber(response?.timings?.prompt_n);
  const llamaOutputTokens = finiteNumber(response?.timings?.predicted_n);

  let inputTokens = promptTokens ?? anthropicInputTokens;
  const normalizedOutputTokens = outputTokens ?? llamaOutputTokens;
  let cacheReadTokens;
  let cacheWriteTokens;
  let cacheMissTokens;

  if (deepSeekHitTokens !== undefined || deepSeekMissTokens !== undefined) {
    cacheReadTokens = deepSeekHitTokens;
    cacheMissTokens = deepSeekMissTokens;
    inputTokens ??= (deepSeekHitTokens ?? 0) + (deepSeekMissTokens ?? 0);
  } else if (provider === 'anthropic') {
    cacheReadTokens = anthropicCacheReadTokens;
    cacheWriteTokens = anthropicCacheCreationTokens;
    cacheMissTokens = anthropicInputTokens;
    if (
      anthropicInputTokens !== undefined ||
      anthropicCacheReadTokens !== undefined ||
      anthropicCacheCreationTokens !== undefined
    ) {
      inputTokens =
        (anthropicInputTokens ?? 0) +
        (anthropicCacheReadTokens ?? 0) +
        (anthropicCacheCreationTokens ?? 0);
    }
  } else if (llamaCacheTokens !== undefined || llamaPromptEvalTokens !== undefined) {
    cacheReadTokens = llamaCacheTokens;
    cacheMissTokens = llamaPromptEvalTokens;
    inputTokens ??= (llamaCacheTokens ?? 0) + (llamaPromptEvalTokens ?? 0);
  } else if (openAiCachedTokens !== undefined) {
    cacheReadTokens = openAiCachedTokens;
    cacheWriteTokens = openAiCacheWriteTokens;
    cacheMissTokens =
      promptTokens !== undefined
        ? Math.max(promptTokens - openAiCachedTokens - (openAiCacheWriteTokens ?? 0), 0)
        : undefined;
  } else if (openAiCacheWriteTokens !== undefined) {
    cacheWriteTokens = openAiCacheWriteTokens;
    cacheMissTokens =
      promptTokens !== undefined ? Math.max(promptTokens - openAiCacheWriteTokens, 0) : undefined;
  }

  const totalTokens =
    reportedTotalTokens ??
    (inputTokens !== undefined || normalizedOutputTokens !== undefined
      ? (inputTokens ?? 0) + (normalizedOutputTokens ?? 0)
      : undefined);
  const normalized = {
    inputTokens,
    outputTokens: normalizedOutputTokens,
    totalTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheMissTokens,
  };
  if (Object.values(normalized).every((value) => value === undefined)) return undefined;
  return Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined));
}

function logCacheUsage(logger, provider, data, verboseLogs) {
  if (!verboseLogs) return;
  const usage = data?.usage || {};
  const normalized = extractLlmUsage(provider, data) || {};
  const totalCacheLookupTokens =
    normalized.cacheReadTokens !== undefined ||
    normalized.cacheWriteTokens !== undefined ||
    normalized.cacheMissTokens !== undefined
      ? (normalized.cacheReadTokens ?? 0) +
        (normalized.cacheWriteTokens ?? 0) +
        (normalized.cacheMissTokens ?? 0)
      : undefined;

  logger.info('cache usage:', {
    provider,
    cache_hit_tokens: normalized.cacheReadTokens,
    cache_miss_tokens: normalized.cacheMissTokens,
    cache_hit_rate_percent: roundedPercent(normalized.cacheReadTokens, totalCacheLookupTokens),
    prompt_tokens: normalized.inputTokens,
    cache_creation_tokens: normalized.cacheWriteTokens,
    raw_usage: usage,
    llama_timings: data?.timings,
  });
}

/**
 * @param {{info: Function, warn?: Function}} logger Client logger.
 * @param {boolean} [verboseLogs] Whether verbose logging is enabled.
 * @param {...unknown} args Values to log.
 */
function logClientVerbose(logger, verboseLogs, ...args) {
  if (!verboseLogs) return;
  logger.info(...args);
}

/**
 * OpenAI-compatible `/chat/completions` client (openai, openrouter, meta_ai,
 * deepseek, openai_comp). `cachePrompt` adds the llama.cpp-specific
 * `cache_prompt` flag; only safe for local servers. An unset temperature is
 * never sent, which is how models that reject the parameter are served.
 * @param {object} options Client options.
 * @param {string} options.baseUrl
 * @param {string} [options.apiKey]
 * @param {string} options.model
 * @param {string} [options.serviceTier]
 * @param {string} [options.reasoningEffort]
 * @param {boolean} [options.cachePrompt]
 * @param {string} [options.promptCacheKey]
 * @param {ReasoningContentMode} [options.reasoningContentMode] Controls when
 *   outbound assistant messages include `reasoning_content`.
 * @param {string} [options.providerLabel]
 * @param {Function} options.fetchImpl HTTP transport.
 * @param {{info: Function, warn?: Function}} options.logger Client logger.
 */
function openAICompatibleClient({
  baseUrl,
  apiKey,
  model,
  serviceTier,
  reasoningEffort,
  cachePrompt = false,
  promptCacheKey = '',
  reasoningContentMode = ReasoningContentMode.ALWAYS,
  providerLabel = 'openai-compatible',
  fetchImpl,
  logger,
}) {
  return {
    async complete({
      prompt = '',
      messages,
      tools,
      toolChoice,
      parallelToolCalls,
      temperature,
      signal,
      verboseLogs = false,
    }) {
      const endpoint = buildChatCompletionsUrl(baseUrl);
      assertSafeTokenTransport(endpoint, apiKey);
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const hasTools = Array.isArray(tools) && tools.length > 0;
      const includeReasoningContent =
        reasoningContentMode === ReasoningContentMode.ALWAYS ||
        (reasoningContentMode === ReasoningContentMode.TOOLS_ONLY && hasTools);
      const body = {
        model,
        messages:
          Array.isArray(messages) && messages.length
            ? messages.map((message) =>
                toProviderMessage(message, {
                  // DeepSeek thinking mode 400s without reasoning_content on
                  // tool follow-ups and ignores it on tool-less requests;
                  // Meta AI Chat Completions does not carry reasoning across turns.
                  includeReasoningContent,
                }),
              )
            : [{ role: 'user', content: prompt }],
      };
      if (Number.isFinite(temperature)) body.temperature = temperature;
      if (serviceTier) body.service_tier = serviceTier;
      if (reasoningEffort) body.reasoning_effort = reasoningEffort;
      if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
      if (cachePrompt) body.cache_prompt = true;
      if (hasTools) body.tools = tools.map(toProviderTool);
      if (hasTools && toolChoice !== undefined) body.tool_choice = toolChoice;
      if (hasTools && parallelToolCalls !== undefined) {
        body.parallel_tool_calls = parallelToolCalls;
      }

      logClientVerbose(logger, verboseLogs, 'raw prompt:', prompt);
      logClientVerbose(logger, verboseLogs, 'request:', { endpoint, body });

      const data = await postJson(fetchImpl, endpoint, headers, body, signal);
      logClientVerbose(logger, verboseLogs, 'raw response data:', data);
      logCacheUsage(logger, providerLabel, data, verboseLogs);
      const message = data?.choices?.[0]?.message;
      const { content, reasoning } = responseTextAndReasoning(message);
      const toolCalls = normalizeToolCalls(message?.tool_calls);
      if (!content && toolCalls.length === 0) throw new Error('Empty LLM response');
      return {
        content,
        reasoning,
        toolCalls,
        // Servers that omit finish_reason normalize to UNKNOWN, which callers
        // read as "not known to be truncated" rather than as a failure.
        finishReason: normalizeFinishReason(data?.choices?.[0]?.finish_reason),
        endpoint,
        model,
        provider: providerLabel,
        usage: extractLlmUsage(providerLabel, data),
      };
    },
  };
}

function anthropicCacheableContent(prompt) {
  const markerAt = prompt.indexOf(ANTHROPIC_CACHE_PREFIX_MARKER);
  if (markerAt === -1) return prompt;

  const splitAt = markerAt + ANTHROPIC_CACHE_PREFIX_MARKER.length;
  const prefix = prompt.slice(0, splitAt);
  const suffix = prompt.slice(splitAt);
  if (!prefix || !suffix) return prompt;

  return [
    { type: 'text', text: prefix, cache_control: ANTHROPIC_CACHE_CONTROL },
    { type: 'text', text: suffix },
  ];
}

/**
 * Anthropic tools use `input_schema` instead of `parameters` and have no
 * `function` wrapper. Builds from the internal `{name, description, parameters}` only.
 * @param {object} tool Internal tool definition.
 */
function toAnthropicTool(tool) {
  return {
    name: tool?.name || '',
    description: tool?.description || '',
    input_schema: tool?.parameters || { type: 'object', properties: {} },
  };
}

/**
 * Maps internal OpenAI-style tool_choice onto Anthropic's dialect ("required"
 * -> {type:"any"}, forced function -> {type:"tool"}). `disable_parallel_tool_use`
 * lives inside tool_choice, so `parallelToolCalls === false` forces a
 * tool_choice even when the caller set none.
 * @param {unknown} toolChoice Requested tool-choice value.
 * @param {boolean|undefined} parallelToolCalls Whether parallel calls are allowed.
 */
function toAnthropicToolChoice(toolChoice, parallelToolCalls) {
  let choice;
  if (toolChoice === 'auto') choice = { type: 'auto' };
  else if (toolChoice === 'none') choice = { type: 'none' };
  else if (toolChoice === 'required') choice = { type: 'any' };
  else if (toolChoice && typeof toolChoice === 'object') {
    choice =
      toolChoice.type === 'function' && toolChoice.function?.name
        ? { type: 'tool', name: toolChoice.function.name }
        : toolChoice;
  }
  if (parallelToolCalls === false) {
    choice = { ...(choice || { type: 'auto' }) };
    if (choice.type !== 'none') choice.disable_parallel_tool_use = true;
  }
  return choice;
}

/**
 * Converts internal message history to Anthropic's format: system messages are
 * hoisted to `system`, assistant tool calls become `tool_use` blocks, and
 * consecutive `tool` messages merge into one user message of `tool_result`
 * blocks (required by Anthropic, results first). Accepts internal shape only.
 * @param {object[]} messages Internal message history.
 */
function toAnthropicMessages(messages) {
  const systemParts = [];
  const output = [];
  for (const message of messages) {
    const role = message?.role || 'user';
    const text = typeof message?.content === 'string' ? message.content : '';
    if (role === 'system') {
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: String(message?.toolCallId ?? ''),
        content: text,
      };
      const previous = output[output.length - 1];
      if (
        previous?.role === 'user' &&
        Array.isArray(previous.content) &&
        previous.content.every((oneBlock) => oneBlock.type === 'tool_result')
      ) {
        previous.content.push(block);
      } else {
        output.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const toolCalls = message?.toolCalls;
    if (role === 'assistant' && Array.isArray(toolCalls) && toolCalls.length) {
      // Tool loops must replay the turn's thinking blocks, unmodified and first,
      // or the API returns a 400.
      const blocks = Array.isArray(message?.thinkingBlocks) ? [...message.thinkingBlocks] : [];
      if (text.trim()) blocks.push({ type: 'text', text });
      toolCalls.forEach((toolCall, index) => {
        const args = toolCall?.arguments;
        blocks.push({
          type: 'tool_use',
          id: toolCall?.id || `tool_${output.length}_${index}`,
          name: toolCall?.name || '',
          input: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
        });
      });
      output.push({ role: 'assistant', content: blocks });
      continue;
    }
    output.push({ role, content: text });
  }
  return { system: systemParts.join('\n\n') || undefined, messages: output };
}

/** Anthropic Messages API client.
 * @param {object} options Client options.
 * @param {string} options.apiKey
 * @param {string} options.model
 * @param {string} [options.serviceTier]
 * @param {number} options.maxOutputTokens Output allowance to request.
 * @param {Function} options.fetchImpl HTTP transport.
 * @param {{info: Function, warn?: Function}} options.logger Client logger.
 */
function anthropicClient({ apiKey, model, serviceTier, maxOutputTokens, fetchImpl, logger }) {
  return {
    async complete({
      prompt = '',
      messages,
      tools,
      toolChoice,
      parallelToolCalls,
      temperature,
      signal,
      verboseLogs = false,
    }) {
      const endpoint = 'https://api.anthropic.com/v1/messages';
      const headers = {
        'Content-Type': 'application/json',
        'x-api-key': apiKey || '',
        'anthropic-version': '2023-06-01',
        // Required for direct browser/extension calls to the Anthropic API.
        'anthropic-dangerous-direct-browser-access': 'true',
      };
      // No top-level cache_control: anthropicCacheableContent already marks the
      // stable prefix, and auto-caching would add a breakpoint on the volatile
      // last block, paying the cache-write premium for content never read back.
      const hasMessages = Array.isArray(messages) && messages.length > 0;
      const translated = hasMessages ? toAnthropicMessages(messages) : null;
      const body = {
        model,
        // Shared with the pipeline planner and capped by the declared context
        // window (see outputBudget.js).
        max_tokens: maxOutputTokens,
        messages: hasMessages
          ? translated.messages
          : [{ role: 'user', content: anthropicCacheableContent(prompt) }],
      };
      if (translated?.system) body.system = translated.system;
      const hasTools = Array.isArray(tools) && tools.length > 0;
      if (hasTools) body.tools = tools.map(toAnthropicTool);
      // tool_choice without tools is a 400 on the Messages API.
      const anthropicToolChoice = hasTools
        ? toAnthropicToolChoice(toolChoice, parallelToolCalls)
        : undefined;
      if (anthropicToolChoice) body.tool_choice = anthropicToolChoice;
      const anthropicServiceTier = toAnthropicServiceTier(serviceTier);
      if (anthropicServiceTier) body.service_tier = anthropicServiceTier;
      if (typeof temperature === 'number' && !anthropicRejectsSamplingParams(model)) {
        body.temperature = temperature;
      }

      logClientVerbose(logger, verboseLogs, 'raw prompt:', prompt);
      logClientVerbose(logger, verboseLogs, 'request:', { endpoint, body });

      const data = await postJson(fetchImpl, endpoint, headers, body, signal);
      logClientVerbose(logger, verboseLogs, 'raw response data:', data);
      logCacheUsage(logger, 'anthropic', data, verboseLogs);
      const blocks = Array.isArray(data?.content) ? data.content : [];
      const textParts = [];
      const reasoningParts = [];
      const thinkingBlocks = [];
      const toolCalls = [];
      for (const block of blocks) {
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
          // Kept verbatim (signature included, even when `thinking` is empty).
          thinkingBlocks.push(block);
        }
        if (block?.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
          reasoningParts.push(block.thinking);
        } else if (block?.type === 'tool_use') {
          // `input` arrives as an already-parsed object, unlike OpenAI's
          // JSON-string `arguments`.
          toolCalls.push({
            id: typeof block.id === 'string' ? block.id : null,
            name: typeof block.name === 'string' ? block.name : '',
            arguments:
              block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                ? block.input
                : {},
          });
        }
      }
      const content = textParts.join('\n').trim();
      const finishReason = normalizeFinishReason(data?.stop_reason);
      if (!content && toolCalls.length === 0) {
        // Thinking tokens count toward max_tokens, so a response can stop after
        // its thinking block and before any text.
        throw new Error(
          isTruncatedFinish(finishReason) ? TRUNCATED_RESPONSE_ERROR : 'Empty LLM response',
        );
      }
      return {
        content,
        reasoning: reasoningParts.join('\n\n').trim() || undefined,
        ...(thinkingBlocks.length ? { thinkingBlocks } : {}),
        toolCalls,
        finishReason,
        endpoint,
        model,
        provider: 'anthropic',
        usage: extractLlmUsage('anthropic', data),
      };
    },
  };
}

/**
 * Models from 4.7 on (e.g. Haiku 5.5) 400 on any `temperature` other than 1,
 * so the parameter is omitted.
 * @param {string} model
 */
function anthropicRejectsSamplingParams(model) {
  const match = /^claude-(?:opus|sonnet|haiku)-(\d+)-(\d+)/.exec(String(model || ''));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 4 || (major === 4 && minor >= 7);
}

function toAnthropicServiceTier(serviceTier) {
  if (serviceTier === ServiceTier.PRIORITY || serviceTier === ServiceTier.AUTO) return 'auto';
  if (serviceTier === ServiceTier.DEFAULT) return 'standard_only';
  return undefined;
}

/**
 * Creates a completion client for a stored provider entry. All clients take the
 * same options and return tool calls as `{id, name, arguments}` with parsed
 * `arguments`.
 *
 * `messages` and `tools` follow one strict internal contract; provider wire
 * shapes (`tool_calls`/`tool_call_id` wrappers, string `arguments`, Anthropic
 * `input_schema`) are never accepted as input. Sole producer: src/chat/articleChat.js.
 *   - message: `{ role, content, reasoning?, thinkingBlocks?, toolCallId?, toolCalls? }`
 *     `thinkingBlocks` are an Anthropic response's raw thinking blocks, replayed
 *     on assistant tool-call messages; `toolCalls` items are
 *     `{ id, name, arguments }` with `arguments` always a plain object.
 *   - tool: `{ name, description, parameters }`.
 *
 * Provider quirks (JSON-string arguments, `call_id` vs `id`, missing ids,
 * `<think>` tags, `thinking` blocks) are tolerated only when parsing responses.
 * @param {object} provider
 * @param {string} provider.type
 * @param {string} provider.model
 * @param {string} [provider.token]
 * @param {string} [provider.url]
 * @param {string} [provider.serviceTier]
 * @param {string} [provider.reasoningEffort]
 * @param {number} [provider.contextWindowTokens] Declared context window; caps
 *   the output allowance requested from the provider.
 * @param {object} [dependencies] Client dependencies.
 * @param {Function} [dependencies.transport] HTTP transport.
 * @param {{info: Function, warn?: Function}} [dependencies.logger] Client logger.
 * @returns {{complete: function({
 *   prompt: string,
 *   messages: Array<{role: string, content: string, reasoning: string, toolCallId: string, toolCalls: Array<{id: string, name: string, arguments: Record<string, unknown>}>}>,
 *   tools: Array<{name: string, description: string, parameters: Record<string, unknown>}>,
 *   toolChoice: unknown,
 *   parallelToolCalls: boolean,
 *   temperature: number|undefined,
 *   signal: AbortSignal,
 *   verboseLogs: boolean
 * }): Promise<{
 *   content: string,
 *   reasoning: string,
 *   toolCalls: Array<{id: string|null, name: string, arguments: Record<string, unknown>}>,
 *   endpoint: string,
 *   model: string,
 *   provider: string,
 *   usage: Record<string, number>
 * }>}}
 */
export function createClient(
  provider,
  { transport = (...args) => globalThis.fetch(...args), logger = log } = {},
) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('Provider is required');
  }
  const { type, model, token, url, serviceTier, reasoningEffort, contextWindowTokens } = provider;
  if (typeof transport !== 'function') throw new Error('LLM transport is required');
  switch (type) {
    case ProviderType.OPENAI:
      return openAICompatibleClient({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: token,
        model,
        serviceTier,
        promptCacheKey: OPENAI_PROMPT_CACHE_KEY,
        providerLabel: 'openai',
        fetchImpl: transport,
        logger,
      });
    case ProviderType.DEEPSEEK:
      return openAICompatibleClient({
        baseUrl: 'https://api.deepseek.com/chat/completions',
        apiKey: token,
        model,
        // Echoed reasoning_content is sent only on tool-carrying requests.
        reasoningContentMode: ReasoningContentMode.TOOLS_ONLY,
        providerLabel: 'deepseek',
        fetchImpl: transport,
        logger,
      });
    case ProviderType.OPENROUTER:
      return openAICompatibleClient({
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: token,
        model,
        serviceTier,
        providerLabel: 'openrouter',
        fetchImpl: transport,
        logger,
      });
    case ProviderType.META_AI:
      return openAICompatibleClient({
        baseUrl: 'https://api.meta.ai/v1',
        apiKey: token,
        model,
        reasoningEffort,
        promptCacheKey: OPENAI_PROMPT_CACHE_KEY,
        reasoningContentMode: ReasoningContentMode.NEVER,
        providerLabel: ProviderType.META_AI,
        fetchImpl: transport,
        logger,
      });
    case ProviderType.OPENAI_COMP:
      if (!url) throw new Error('OpenAI-compatible provider requires a base URL');
      return openAICompatibleClient({
        baseUrl: url,
        apiKey: token,
        model,
        cachePrompt: true,
        providerLabel: 'openai-compatible',
        fetchImpl: transport,
        logger,
      });
    case ProviderType.ANTHROPIC:
      return anthropicClient({
        apiKey: token,
        model,
        serviceTier,
        maxOutputTokens: resolveMaxOutputTokens(contextWindowTokens),
        fetchImpl: transport,
        logger,
      });
    default:
      throw new Error(`Unsupported provider type: ${type}`);
  }
}
