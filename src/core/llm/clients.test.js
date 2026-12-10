import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createClient,
  buildChatCompletionsUrl,
  extractLlmUsage,
  stripThink,
  parseRetryAfterMs,
} from './clients.js';
import { FinishReason } from './completionStatus.js';
import { LLM_MAX_OUTPUT_TOKENS } from './outputBudget.js';

function okJson(json) {
  return { ok: true, status: 200, json: async () => json };
}

describe('buildChatCompletionsUrl', () => {
  it('appends /v1/chat/completions to a bare host', () => {
    expect(buildChatCompletionsUrl('http://host:8989')).toBe(
      'http://host:8989/v1/chat/completions',
    );
  });

  it('appends /chat/completions when base already ends in /vN', () => {
    expect(buildChatCompletionsUrl('https://api.example.com/v1')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
  });

  it('returns a full chat/completions URL unchanged', () => {
    expect(buildChatCompletionsUrl('http://host/v1/chat/completions')).toBe(
      'http://host/v1/chat/completions',
    );
  });

  it('strips trailing slashes and rejects empty', () => {
    expect(buildChatCompletionsUrl('http://host/')).toBe('http://host/v1/chat/completions');
    expect(() => buildChatCompletionsUrl('  ')).toThrow(/required/);
  });
});

describe('stripThink', () => {
  it('removes think blocks and trims', () => {
    expect(stripThink('<think>x</think> hi ')).toBe('hi');
  });
});

describe('extractLlmUsage', () => {
  it('normalizes OpenAI token and prompt-cache usage', () => {
    expect(
      extractLlmUsage('openai', {
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 100,
          total_tokens: 1300,
          prompt_tokens_details: { cached_tokens: 900 },
          completion_tokens_details: { reasoning_tokens: 40 },
        },
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 100,
      totalTokens: 1300,
      reasoningTokens: 40,
      cacheReadTokens: 900,
      cacheMissTokens: 300,
    });
  });

  it('separates OpenRouter cache writes from uncached prompt tokens', () => {
    expect(
      extractLlmUsage('openrouter', {
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 100,
          total_tokens: 1300,
          prompt_tokens_details: { cached_tokens: 900, cache_write_tokens: 100 },
        },
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 100,
      totalTokens: 1300,
      cacheReadTokens: 900,
      cacheWriteTokens: 100,
      cacheMissTokens: 200,
    });
  });

  it('includes Anthropic cache reads and writes in normalized input', () => {
    expect(
      extractLlmUsage('anthropic', {
        usage: {
          input_tokens: 50,
          output_tokens: 15,
          output_tokens_details: { thinking_tokens: 10 },
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 3000,
        },
      }),
    ).toEqual({
      inputTokens: 4050,
      outputTokens: 15,
      reasoningTokens: 10,
      totalTokens: 4065,
      cacheReadTokens: 3000,
      cacheWriteTokens: 1000,
      cacheMissTokens: 50,
    });
  });

  it('uses llama.cpp timing counts when standard usage is absent', () => {
    expect(
      extractLlmUsage('openai-compatible', {
        timings: { cache_n: 80, prompt_n: 20, predicted_n: 12 },
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 12,
      totalTokens: 112,
      cacheReadTokens: 80,
      cacheMissTokens: 20,
    });
  });
});

describe('createClient dispatch', () => {
  let consoleInfoSpy;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    consoleInfoSpy.mockRestore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('throws for unsupported types', () => {
    expect(() => createClient({ type: 'ghost', model: 'm' })).toThrow(/Unsupported/);
    expect(() => createClient(null)).toThrow(/required/);
  });

  it('uses an injected transport instead of global fetch', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue(okJson({ choices: [{ message: { content: 'injected' } }] }));
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' }, { transport });

    await expect(client.complete({ prompt: 'hello' })).resolves.toMatchObject({
      content: 'injected',
    });
    expect(transport).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('resolves the default transport at request time', async () => {
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' });
    const lateFetch = vi
      .fn()
      .mockResolvedValue(okJson({ choices: [{ message: { content: 'late global' } }] }));
    vi.stubGlobal('fetch', lateFetch);

    await expect(client.complete({ prompt: 'hello' })).resolves.toMatchObject({
      content: 'late global',
    });
    expect(lateFetch).toHaveBeenCalledOnce();
  });

  it('skips raw request/response dumps unless verboseLogs is enabled', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [{ message: { content: 'hi' } }],
        usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' });

    await client.complete({ prompt: 'quiet' });
    expect(consoleInfoSpy).not.toHaveBeenCalled();

    await client.complete({ prompt: 'loud', verboseLogs: true });
    expect(consoleInfoSpy).toHaveBeenCalledWith('PageToLLM Canvas LLM client raw prompt:', 'loud');
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client request:',
      expect.objectContaining({ endpoint: 'https://api.openai.com/v1/chat/completions' }),
    );
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client raw response data:',
      expect.objectContaining({ choices: expect.any(Array) }),
    );
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client cache usage:',
      expect.objectContaining({ provider: 'openai' }),
    );
  });

  it('refuses token transport to invalid provider URLs', async () => {
    const client = createClient({
      type: 'openai_comp',
      model: 'm',
      token: 'sk-1',
      url: 'not-a-valid-url',
    });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow(/valid URL/);
  });

  it('refuses token transport to non-HTTPS remote endpoints', async () => {
    const client = createClient({
      type: 'openai_comp',
      model: 'm',
      token: 'sk-1',
      url: 'http://remote.example.com/v1',
    });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow(/non-HTTPS/);
  });

  it('openai client posts to api.openai.com with bearer token and cache key, no cache_prompt', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [{ message: { content: 'hi' } }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 12,
          total_tokens: 1212,
          prompt_tokens_details: { cached_tokens: 900 },
        },
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' });
    const out = await client.complete({ prompt: 'p', temperature: 0.3, verboseLogs: true });
    expect(out.content).toBe('hi');
    expect(consoleInfoSpy).toHaveBeenCalledWith('PageToLLM Canvas LLM client cache usage:', {
      provider: 'openai',
      cache_hit_tokens: 900,
      cache_miss_tokens: 300,
      cache_hit_rate_percent: 75,
      prompt_tokens: 1200,
      cache_creation_tokens: undefined,
      raw_usage: {
        prompt_tokens: 1200,
        completion_tokens: 12,
        total_tokens: 1212,
        prompt_tokens_details: { cached_tokens: 900 },
      },
      llama_timings: undefined,
    });

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer sk-1');
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'p' }],
      temperature: 0.3,
      prompt_cache_key: 'pagetollm-canvas',
    });
    expect(body.cache_prompt).toBeUndefined();
  });

  it('openai client omits temperature when the caller leaves it unset', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({ type: 'openai', model: 'o3', token: 'k' });
    await client.complete({ prompt: 'p' });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body).toEqual({
      model: 'o3',
      messages: [{ role: 'user', content: 'p' }],
      prompt_cache_key: 'pagetollm-canvas',
    });
    expect('temperature' in body).toBe(false);
  });

  it('openai client sends the configured temperature for any model', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({ type: 'openai', model: 'gpt-5-nano', token: 'k' });
    await client.complete({ prompt: 'p', temperature: 0 });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.temperature).toBe(0);
  });

  it('openai client forwards configured flex service tier', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({
      type: 'openai',
      model: 'gpt-4o',
      token: 'k',
      serviceTier: 'flex',
    });
    await client.complete({ prompt: 'p' });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.service_tier).toBe('flex');
  });

  it('openai_comp client sends the temperature it is given', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({ type: 'openai_comp', model: 'gpt-5-nano', url: 'http://h' });
    await client.complete({ prompt: 'p', temperature: 0.2 });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.temperature).toBe(0.2);
  });

  it('openrouter client posts to openrouter.ai', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({ type: 'openrouter', model: 'openai/gpt-4o-mini', token: 'k' });
    await client.complete({ prompt: 'p' });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.prompt_cache_key).toBeUndefined();
    expect(body.cache_prompt).toBeUndefined();
  });

  it('openrouter client forwards configured service tier', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({
      type: 'openrouter',
      model: 'openai/gpt-5',
      token: 'k',
      serviceTier: 'priority',
    });
    await client.complete({ prompt: 'p' });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.service_tier).toBe('priority');
  });

  it('deepseek client posts to api.deepseek.com without OpenAI or llama.cpp cache knobs', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [{ message: { content: 'hi' } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          total_tokens: 1010,
          prompt_cache_hit_tokens: 640,
          prompt_cache_miss_tokens: 360,
        },
      }),
    );
    const client = createClient({ type: 'deepseek', model: 'deepseek-flash', token: 'k' });
    await client.complete({ prompt: 'p', verboseLogs: true });
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client cache usage:',
      expect.objectContaining({
        provider: 'deepseek',
        cache_hit_tokens: 640,
        cache_miss_tokens: 360,
        cache_hit_rate_percent: 64,
      }),
    );
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer k');
    const body = JSON.parse(init.body);
    expect(body.prompt_cache_key).toBeUndefined();
    expect(body.cache_prompt).toBeUndefined();
  });

  it('deepseek client keeps reasoning_content on tool-carrying requests (API 400s when missing)', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'done' } }] }));
    const client = createClient({ type: 'deepseek', model: 'deepseek-flash', token: 'k' });
    const tools = [
      {
        name: 'highlight_span',
        description: 'Highlight evidence',
        parameters: { type: 'object', properties: {} },
      },
    ];
    await client.complete({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: '',
          reasoning: 'thinking-mode trace fed back into the tool loop',
          toolCalls: [{ id: 'call-1', name: 'highlight_span', arguments: { a: 1 } }],
        },
        { role: 'tool', content: 'result', toolCallId: 'call-1' },
      ],
      tools,
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages[0]).toEqual({ role: 'user', content: 'q' });
    expect(body.messages[1].reasoning_content).toBe(
      'thinking-mode trace fed back into the tool loop',
    );
    expect(body.messages[1].tool_calls[0].function.arguments).toBe('{"a":1}');
    expect(body.messages[2]).toEqual({
      role: 'tool',
      content: 'result',
      tool_call_id: 'call-1',
    });
  });

  it('deepseek client omits reasoning_content on tool-less requests (API ignores it there)', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'done' } }] }));
    const client = createClient({ type: 'deepseek', model: 'deepseek-flash', token: 'k' });
    await client.complete({
      messages: [{ role: 'assistant', content: 'hi', reasoning: 'trace' }],
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages[0]).toEqual({ role: 'assistant', content: 'hi' });
    expect(body.tools).toBeUndefined();
  });

  it('openai-compatible clients still forward reasoning_content', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'done' } }] }));
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });
    await client.complete({
      messages: [{ role: 'assistant', content: '', reasoning: 'trace' }],
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages[0].reasoning_content).toBe('trace');
  });

  it('meta_ai client posts to api.meta.ai/v1 with bearer token and prompt_cache_key, omitting unset optional fields', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [{ message: { content: 'hello from muse' } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 50,
          total_tokens: 1050,
          prompt_tokens_details: { cached_tokens: 600 },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      }),
    );
    const client = createClient({
      type: 'meta_ai',
      model: 'muse-spark-1.3',
      token: 'LLM_123_secret',
    });
    const result = await client.complete({ prompt: 'p' });
    expect(result).toMatchObject({
      content: 'hello from muse',
      provider: 'meta_ai',
      model: 'muse-spark-1.3',
      usage: {
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
        reasoningTokens: 20,
        cacheReadTokens: 600,
        cacheMissTokens: 400,
      },
    });
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.meta.ai/v1/chat/completions');
    expect(init.headers.Authorization).toBe('Bearer LLM_123_secret');
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      model: 'muse-spark-1.3',
      messages: [{ role: 'user', content: 'p' }],
      prompt_cache_key: 'pagetollm-canvas',
    });
    expect(body.cache_prompt).toBeUndefined();
    expect(body.service_tier).toBeUndefined();
    expect('temperature' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
  });

  it('meta_ai client forwards configured reasoning_effort and temperature', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({
      type: 'meta_ai',
      model: 'muse-ember-1.1',
      token: 'LLM_123_secret',
      reasoningEffort: 'low',
    });
    await client.complete({ prompt: 'p', temperature: 0.7 });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body).toEqual({
      model: 'muse-ember-1.1',
      messages: [{ role: 'user', content: 'p' }],
      temperature: 0.7,
      reasoning_effort: 'low',
      prompt_cache_key: 'pagetollm-canvas',
    });
  });

  it('meta_ai client omits reasoning_content on both tool-less and tool-carrying requests while forwarding tools', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call-2',
                  type: 'function',
                  function: { name: 'highlight_span', arguments: '{"start_line":1,"end_line":2}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    );
    const client = createClient({
      type: 'meta_ai',
      model: 'muse-spark-1.3',
      token: 'LLM_123_secret',
    });

    await client.complete({
      messages: [{ role: 'assistant', content: 'hi', reasoning: 'prior reasoning' }],
    });
    const toolLessBody = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(toolLessBody.messages[0]).toEqual({ role: 'assistant', content: 'hi' });
    expect('reasoning_content' in toolLessBody.messages[0]).toBe(false);

    const tools = [
      {
        name: 'highlight_span',
        description: 'Highlight evidence',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const result = await client.complete({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: '',
          reasoning: 'prior reasoning',
          toolCalls: [{ id: 'call-1', name: 'highlight_span', arguments: { a: 1 } }],
        },
        { role: 'tool', content: 'result', toolCallId: 'call-1' },
      ],
      tools,
      toolChoice: 'auto',
      parallelToolCalls: true,
    });
    const toolBody = JSON.parse(vi.mocked(fetch).mock.calls[1][1].body);
    expect('reasoning_content' in toolBody.messages[1]).toBe(false);
    expect(toolBody.messages[1].tool_calls[0].function.arguments).toBe('{"a":1}');
    expect(toolBody.messages[2]).toEqual({
      role: 'tool',
      content: 'result',
      tool_call_id: 'call-1',
    });
    expect(toolBody.tools[0].function.name).toBe('highlight_span');
    expect(toolBody.tool_choice).toBe('auto');
    expect(toolBody.parallel_tool_calls).toBe(true);
    expect(result.toolCalls).toEqual([
      { id: 'call-2', name: 'highlight_span', arguments: { start_line: 1, end_line: 2 } },
    ]);
  });

  it('openai_comp client requires a url and adds cache_prompt', async () => {
    expect(() => createClient({ type: 'openai_comp', model: 'm' })).toThrow(/base URL/);

    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [{ message: { content: 'hi' } }],
        usage: {
          completion_tokens: 20,
          prompt_tokens: 80,
          total_tokens: 100,
          prompt_tokens_details: { cached_tokens: 50 },
        },
        timings: {
          cache_n: 50,
          prompt_n: 30,
          prompt_ms: 12,
          predicted_n: 20,
          predicted_ms: 35,
        },
      }),
    );
    const client = createClient({ type: 'openai_comp', model: 'm', url: 'http://host:8989' });
    await client.complete({ prompt: 'p', verboseLogs: true });
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client cache usage:',
      expect.objectContaining({
        provider: 'openai-compatible',
        cache_hit_tokens: 50,
        cache_miss_tokens: 30,
        cache_hit_rate_percent: 62.5,
        llama_timings: expect.objectContaining({ cache_n: 50, prompt_n: 30 }),
      }),
    );
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('http://host:8989/v1/chat/completions');
    expect(JSON.parse(init.body).cache_prompt).toBe(true);
  });

  it('openai_comp sends message history and tools and parses tool-only responses', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: null,
              reasoning_content: 'I found the evidence.',
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'highlight_span',
                    arguments: '{"start_line":2,"end_line":3}',
                  },
                },
              ],
            },
          },
        ],
      }),
    );
    const client = createClient({ type: 'openai_comp', model: 'm', url: 'http://localhost:8989' });
    const result = await client.complete({
      messages: [
        { role: 'system', content: 'system' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'prior', name: 'highlight_span', arguments: { start_line: 1, end_line: 1 } },
          ],
        },
        { role: 'tool', content: 'Highlighted lines 1-1.', toolCallId: 'prior' },
      ],
      tools: [
        {
          name: 'highlight_span',
          description: 'Highlight evidence',
          parameters: { type: 'object', properties: {} },
        },
      ],
      toolChoice: 'auto',
      parallelToolCalls: true,
    });

    expect(result).toMatchObject({
      content: '',
      reasoning: 'I found the evidence.',
      toolCalls: [
        {
          id: 'call-1',
          name: 'highlight_span',
          arguments: { start_line: 2, end_line: 3 },
        },
      ],
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages[1].tool_calls[0].function.arguments).toBe('{"start_line":1,"end_line":1}');
    expect(body.messages[2].tool_call_id).toBe('prior');
    expect(body.tools[0].function.name).toBe('highlight_span');
    expect(body.tool_choice).toBe('auto');
    expect(body.parallel_tool_calls).toBe(true);
  });

  it('openai client forwards tools and tool_choice and parses tool calls', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call-9',
                  type: 'function',
                  function: { name: 'highlight_span', arguments: '{"start_line":4,"end_line":5}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });
    const result = await client.complete({
      messages: [{ role: 'user', content: 'q' }],
      tools: [
        {
          name: 'highlight_span',
          description: 'Highlight evidence',
          parameters: { type: 'object', properties: {} },
        },
      ],
      toolChoice: 'required',
      parallelToolCalls: false,
    });

    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'highlight_span',
          description: 'Highlight evidence',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
    expect(body.tool_choice).toBe('required');
    expect(body.parallel_tool_calls).toBe(false);
    expect(result.toolCalls).toEqual([
      { id: 'call-9', name: 'highlight_span', arguments: { start_line: 4, end_line: 5 } },
    ]);
  });

  it('openai-compatible client tolerates call_id and missing ids in inbound tool_calls', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  call_id: 'call-legacy',
                  type: 'function',
                  function: { name: 'highlight_span', arguments: '{"start_line":1,"end_line":2}' },
                },
                {
                  type: 'function',
                  function: { name: 'highlight_span', arguments: '{}' },
                },
              ],
            },
          },
        ],
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });
    const result = await client.complete({ prompt: 'p' });
    expect(result.toolCalls).toEqual([
      { id: 'call-legacy', name: 'highlight_span', arguments: { start_line: 1, end_line: 2 } },
      { id: null, name: 'highlight_span', arguments: {} },
    ]);
  });

  it.each([null, undefined, ''])(
    'openai-compatible client normalizes empty inbound tool arguments (%s) to an object',
    async (argumentsValue) => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-empty',
                    type: 'function',
                    function: { name: 'highlight_span', arguments: argumentsValue },
                  },
                ],
              },
            },
          ],
        }),
      );
      const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });

      await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
        toolCalls: [{ id: 'call-empty', name: 'highlight_span', arguments: {} }],
      });
    },
  );

  it('openai-compatible client preserves object-valued inbound tool arguments', async () => {
    const inboundArguments = { start_line: 2, end_line: 3 };
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call-object',
                  type: 'function',
                  function: { name: 'highlight_span', arguments: inboundArguments },
                },
              ],
            },
          },
        ],
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });

    await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
      toolCalls: [{ id: 'call-object', name: 'highlight_span', arguments: inboundArguments }],
    });
  });

  it.each([
    ['array value', []],
    ['numeric value', 42],
    ['boolean value', true],
  ])(
    'openai-compatible client rejects a non-object %s for inbound tool arguments',
    async (_, argumentsValue) => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-invalid',
                    type: 'function',
                    function: { name: 'highlight_span', arguments: argumentsValue },
                  },
                ],
              },
            },
          ],
        }),
      );
      const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });

      await expect(client.complete({ prompt: 'p' })).rejects.toThrow(
        'Tool-call arguments must be a JSON object',
      );
    },
  );

  it.each([
    ['malformed JSON', '{"start_line":'],
    ['JSON array', '[1,2]'],
    ['JSON null', 'null'],
    ['JSON number', '42'],
    ['JSON string', '"value"'],
  ])(
    'openai-compatible client rejects %s in string-encoded tool arguments',
    async (label, argumentsValue) => {
      vi.mocked(fetch).mockResolvedValue(
        okJson({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-invalid-json',
                    type: 'function',
                    function: { name: 'highlight_span', arguments: argumentsValue },
                  },
                ],
              },
            },
          ],
        }),
      );
      const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });

      const expectedMessage =
        label === 'malformed JSON'
          ? 'Invalid tool-call arguments JSON:'
          : 'Tool-call arguments must decode to a JSON object';
      await expect(client.complete({ prompt: 'p' })).rejects.toThrow(expectedMessage);
    },
  );

  it('openai-compatible client combines <think> tags and reasoning_content into reasoning', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        choices: [
          {
            message: {
              content: '<think>pondering</think>final answer',
              reasoning_content: 'also considered this',
            },
          },
        ],
      }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'k' });
    const result = await client.complete({ prompt: 'p' });
    expect(result.content).toBe('final answer');
    expect(result.reasoning).toBe('also considered this\n\npondering');
  });

  it('omits tool_choice and parallel_tool_calls when no tools are sent', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({ type: 'openrouter', model: 'openai/gpt-4o-mini', token: 'k' });
    await client.complete({ prompt: 'p', toolChoice: 'auto', parallelToolCalls: true });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.parallel_tool_calls).toBeUndefined();
  });

  it('refuses to send bearer tokens to non-HTTPS non-local custom URLs', async () => {
    const client = createClient({
      type: 'openai_comp',
      model: 'm',
      token: 'secret',
      url: 'http://host:8989',
    });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow(/non-HTTPS/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows bearer tokens to localhost custom URLs', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
    const client = createClient({
      type: 'openai_comp',
      model: 'm',
      token: 'secret',
      url: 'http://localhost:8989',
    });
    await client.complete({ prompt: 'p' });
    expect(vi.mocked(fetch).mock.calls[0][1].headers.Authorization).toBe('Bearer secret');
  });

  it.each(['http://127.0.0.1:8989', 'http://[::1]:8989'])(
    'allows bearer tokens to loopback URL %s',
    async (url) => {
      vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'hi' } }] }));
      const client = createClient({ type: 'openai_comp', model: 'm', token: 'secret', url });
      await client.complete({ prompt: 'p' });
      expect(vi.mocked(fetch).mock.calls[0][1].headers.Authorization).toBe('Bearer secret');
    },
  );

  it('openai-compatible client throws on non-ok and empty content', async () => {
    const client = createClient({ type: 'openai', model: 'm', token: 'k' });

    vi.mocked(fetch).mockResolvedValue({ ok: false, status: 503, text: async () => 'down' });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow('LLM HTTP 503: down');

    vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: '  ' } }] }));
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow('Empty LLM response');
  });

  it('anthropic client posts to the messages API and joins text blocks', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        content: [
          { type: 'text', text: 'line1' },
          { type: 'thinking', thinking: 'ignored' },
          { type: 'text', text: 'line2' },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 15,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 3000,
        },
      }),
    );
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'sk-ant' });
    const out = await client.complete({ prompt: 'p', temperature: 0.5, verboseLogs: true });
    expect(out.content).toBe('line1\nline2');
    expect(consoleInfoSpy).toHaveBeenCalledWith(
      'PageToLLM Canvas LLM client cache usage:',
      expect.objectContaining({
        provider: 'anthropic',
        cache_hit_tokens: 3000,
        cache_miss_tokens: 50,
        cache_creation_tokens: 1000,
      }),
    );

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.headers['x-api-key']).toBe('sk-ant');
    expect(init.headers['anthropic-version']).toBe('2023-06-01');
    expect(init.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    const body = JSON.parse(init.body);
    expect(body.max_tokens).toBe(LLM_MAX_OUTPUT_TOKENS);
    // No marker means no stable prefix, so don't auto-cache the volatile prompt.
    expect(body.cache_control).toBeUndefined();
    expect(body.temperature).toBe(0.5);
    expect(body.messages).toEqual([{ role: 'user', content: 'p' }]);
  });

  it('anthropic client narrows max_tokens to the declared context window', async () => {
    // An unhonorable 32000 is a non-retryable 400 that fails every request.
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    const client = createClient({
      type: 'anthropic',
      model: 'claude-haiku-4-5',
      token: 'sk-ant',
      contextWindowTokens: 8192,
    });
    await client.complete({ prompt: 'p' });
    const { max_tokens: maxTokens } = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(maxTokens).toBeLessThanOrEqual(8192);
    expect(maxTokens).toBeLessThan(LLM_MAX_OUTPUT_TOKENS);
  });

  it('anthropic client maps supported service tiers to native request values', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    const priorityClient = createClient({
      type: 'anthropic',
      model: 'claude-haiku-4-5',
      token: 'k',
      serviceTier: 'priority',
    });
    await priorityClient.complete({ prompt: 'p' });
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1].body).service_tier).toBe('auto');

    const standardClient = createClient({
      type: 'anthropic',
      model: 'claude-haiku-4-5',
      token: 'k',
      serviceTier: 'default',
    });
    await standardClient.complete({ prompt: 'p' });
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1][1].body).service_tier).toBe('standard_only');
  });

  it('anthropic client marks the stable prompt prefix as an explicit cache breakpoint', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await client.complete({
      prompt: 'Static rules\n<pagetollm_input>\nDynamic article text\n</pagetollm_input>',
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Static rules\n<pagetollm_input>\n',
            cache_control: { type: 'ephemeral' },
          },
          { type: 'text', text: 'Dynamic article text\n</pagetollm_input>' },
        ],
      },
    ]);
    // Neither the dynamic suffix nor a top-level auto-cache may add a breakpoint.
    expect(body.messages[0].content[1].cache_control).toBeUndefined();
    expect(body.cache_control).toBeUndefined();
  });

  // Splitting at the first delimiter stops a payload echoing the opening tag
  // from moving the breakpoint and leaking dynamic text into the cached prefix.
  it('anthropic client splits at the first delimiter even when the payload echoes it', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await client.complete({
      prompt:
        'Static rules\n<pagetollm_input>\nDynamic\n<pagetollm_input>\nmore\n</pagetollm_input>',
    });

    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.messages[0].content[0]).toEqual({
      type: 'text',
      text: 'Static rules\n<pagetollm_input>\n',
      cache_control: { type: 'ephemeral' },
    });
    expect(body.messages[0].content[1]).toEqual({
      type: 'text',
      text: 'Dynamic\n<pagetollm_input>\nmore\n</pagetollm_input>',
    });
  });

  it('anthropic client throws when no text blocks are returned', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow('Empty LLM response');
  });

  it('anthropic client omits temperature for models that reject sampling parameters', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    for (const model of ['claude-haiku-5-5', 'claude-opus-4-7']) {
      const client = createClient({ type: 'anthropic', model, token: 'k' });
      await client.complete({ prompt: 'p', temperature: 0.5 });
    }
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect('temperature' in JSON.parse(init.body)).toBe(false);
    }
  });

  it('anthropic client reports a thinking-only max_tokens stop as truncation', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        content: [{ type: 'thinking', thinking: '', signature: 'sig' }],
        stop_reason: 'max_tokens',
      }),
    );
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-5-5', token: 'k' });
    await expect(client.complete({ prompt: 'p' })).rejects.toThrow(/truncated/);
  });

  it('anthropic client returns raw thinking blocks and replays them first on tool-call messages', async () => {
    const thinking = [
      { type: 'thinking', thinking: '', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque' },
    ];
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        content: [...thinking, { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }],
        stop_reason: 'tool_use',
      }),
    );
    const client = createClient({ type: 'anthropic', model: 'claude-sonnet-5-5', token: 'k' });
    const out = await client.complete({ prompt: 'p' });
    expect(out.thinkingBlocks).toEqual(thinking);

    await client.complete({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: 'calling',
          thinkingBlocks: out.thinkingBlocks,
          toolCalls: out.toolCalls,
        },
        { role: 'tool', toolCallId: 't1', content: 'result' },
      ],
    });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[1][1].body);
    expect(body.messages[1].content).toEqual([
      ...thinking,
      { type: 'text', text: 'calling' },
      { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } },
    ]);
  });

  it('anthropic client translates history, tools and tool_choice to the Messages API format', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'done' }] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await client.complete({
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: 'checking',
          toolCalls: [
            { id: 'toolu_1', name: 'highlight_span', arguments: { start_line: 1, end_line: 2 } },
            { id: 'toolu_2', name: 'highlight_span', arguments: { start_line: 5, end_line: 5 } },
          ],
        },
        { role: 'tool', content: 'Highlighted lines 1-2.', toolCallId: 'toolu_1' },
        { role: 'tool', content: 'Highlighted lines 5-5.', toolCallId: 'toolu_2' },
      ],
      tools: [
        {
          name: 'highlight_span',
          description: 'Highlight evidence',
          parameters: { type: 'object', properties: {} },
        },
      ],
      toolChoice: 'required',
      parallelToolCalls: false,
    });

    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.system).toBe('be brief');
    expect(body.tools).toEqual([
      {
        name: 'highlight_span',
        description: 'Highlight evidence',
        input_schema: { type: 'object', properties: {} },
      },
    ]);
    expect(body.tool_choice).toEqual({ type: 'any', disable_parallel_tool_use: true });
    expect(body.messages).toEqual([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'checking' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'highlight_span',
            input: { start_line: 1, end_line: 2 },
          },
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'highlight_span',
            input: { start_line: 5, end_line: 5 },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'Highlighted lines 1-2.' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: 'Highlighted lines 5-5.' },
        ],
      },
    ]);
  });

  it.each([
    ['auto', { type: 'auto' }],
    ['none', { type: 'none' }],
    [
      { type: 'function', function: { name: 'lookup' } },
      { type: 'tool', name: 'lookup' },
    ],
  ])('maps Anthropic tool choice %j', async (toolChoice, expected) => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'done' }] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await client.complete({ prompt: 'p', tools: [{ name: 'lookup' }], toolChoice });
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1].body).tool_choice).toEqual(expected);
  });

  it('anthropic client parses tool_use blocks and accepts tool-only responses', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({
        stop_reason: 'tool_use',
        content: [
          { type: 'thinking', thinking: 'find the span' },
          {
            type: 'tool_use',
            id: 'toolu_9',
            name: 'highlight_span',
            input: { start_line: 3, end_line: 4 },
          },
        ],
      }),
    );
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    const result = await client.complete({
      messages: [{ role: 'user', content: 'q' }],
      tools: [{ name: 'highlight_span', description: '', parameters: { type: 'object' } }],
    });
    expect(result.content).toBe('');
    expect(result.reasoning).toBe('find the span');
    expect(result.toolCalls).toEqual([
      { id: 'toolu_9', name: 'highlight_span', arguments: { start_line: 3, end_line: 4 } },
    ]);
  });

  it('anthropic client omits tool_choice when no tools are configured', async () => {
    vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'ok' }] }));
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    await client.complete({ prompt: 'p', toolChoice: 'required', parallelToolCalls: false });
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
  });

  it.each([
    ['openai', { type: 'openai', model: 'gpt-4o', token: 'k' }],
    ['anthropic', { type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' }],
  ])(
    'keeps tools declared when disabling tool use after an exhausted turn (%s)',
    async (_name, config) => {
      vi.mocked(fetch).mockResolvedValue(okJson({ content: [{ type: 'text', text: 'done' }] }));
      if (config.type === 'openai') {
        vi.mocked(fetch).mockResolvedValue(okJson({ choices: [{ message: { content: 'done' } }] }));
      }
      const client = createClient(config);
      await client.complete({
        messages: [
          { role: 'user', content: 'inspect the article' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'tool-1', name: 'highlight_span', arguments: { start_line: 1, end_line: 1 } },
            ],
          },
          { role: 'tool', content: 'Highlighted lines 1-1.', toolCallId: 'tool-1' },
        ],
        tools: [
          {
            name: 'highlight_span',
            description: 'Highlight evidence',
            parameters: { type: 'object', properties: {} },
          },
        ],
        toolChoice: 'none',
      });

      const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1].body);
      expect(body.tools).toBeDefined();
      expect(body.tool_choice).toEqual(config.type === 'anthropic' ? { type: 'none' } : 'none');
      if (config.type === 'anthropic') {
        expect(body.messages[1].content).toContainEqual({
          type: 'tool_use',
          id: 'tool-1',
          name: 'highlight_span',
          input: { start_line: 1, end_line: 1 },
        });
        expect(body.messages[2].content).toContainEqual({
          type: 'tool_result',
          tool_use_id: 'tool-1',
          content: 'Highlighted lines 1-1.',
        });
      } else {
        expect(body.messages[1].tool_calls[0]).toMatchObject({
          id: 'tool-1',
          type: 'function',
          function: {
            name: 'highlight_span',
            arguments: '{"start_line":1,"end_line":1}',
          },
        });
        expect(body.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'tool-1' });
      }
    },
  );

  it('openai-compatible client handles non-ok responses with status and Retry-After', async () => {
    const client = createClient({ type: 'openai', model: 'm', token: 'k' });
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'Rate limit exceeded',
      headers: { get: (name) => (name === 'Retry-After' ? '30' : null) },
    });
    try {
      await client.complete({ prompt: 'p' });
      expect.fail('Should have thrown');
    } catch (e) {
      expect(e.status).toBe(429);
      expect(e.retryAfterMs).toBe(30000);
      expect(e.message).toContain('LLM HTTP 429: Rate limit exceeded');
    }
  });

  it('anthropic client handles non-ok responses with status and Retry-After', async () => {
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'k' });
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'Rate limit exceeded',
      headers: { get: (name) => (name === 'Retry-After' ? '15' : null) },
    });
    try {
      await client.complete({ prompt: 'p' });
      expect.fail('Should have thrown');
    } catch (e) {
      expect(e.status).toBe(429);
      expect(e.retryAfterMs).toBe(15000);
      expect(e.message).toContain('LLM HTTP 429: Rate limit exceeded');
    }
  });

  describe('parseRetryAfterMs', () => {
    it('returns undefined for empty, null, undefined or invalid values', () => {
      expect(parseRetryAfterMs()).toBeUndefined();
      expect(parseRetryAfterMs(null)).toBeUndefined();
      expect(parseRetryAfterMs('')).toBeUndefined();
      expect(parseRetryAfterMs('not-a-number-or-date')).toBeUndefined();
    });

    it('parses integer seconds correctly', () => {
      expect(parseRetryAfterMs('120')).toBe(120000);
      expect(parseRetryAfterMs('  30  ')).toBe(30000);
    });

    it('parses HTTP-date in the future', () => {
      const now = 1600000000000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const dateStr = new Date(now + 5000).toUTCString();
      expect(parseRetryAfterMs(dateStr)).toBe(5000);
    });

    it('floors past HTTP-dates to 0', () => {
      const now = 1600000000000;
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const dateStr = new Date(now - 5000).toUTCString();
      expect(parseRetryAfterMs(dateStr)).toBe(0);
    });
  });
});

describe('provider completion status', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports an openai-compatible output-limit stop as truncated', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okJson({ choices: [{ message: { content: 'half a sen' }, finish_reason: 'length' }] }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' });
    await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
      content: 'half a sen',
      finishReason: FinishReason.TRUNCATED,
    });
  });

  it('reports a complete openai-compatible response and a missing finish_reason', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      okJson({ choices: [{ message: { content: 'done' }, finish_reason: 'stop' }] }),
    );
    const client = createClient({ type: 'openai', model: 'gpt-4o', token: 'sk-1' });
    await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
      finishReason: FinishReason.COMPLETE,
    });

    vi.mocked(fetch).mockResolvedValueOnce(okJson({ choices: [{ message: { content: 'done' } }] }));
    await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
      finishReason: FinishReason.UNKNOWN,
    });
  });

  it('reports anthropic max_tokens as truncated and tool_use as a tool-call finish', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      okJson({ content: [{ type: 'text', text: 'half a sen' }], stop_reason: 'max_tokens' }),
    );
    const client = createClient({ type: 'anthropic', model: 'claude-haiku-4-5', token: 'sk-ant' });
    await expect(client.complete({ prompt: 'p' })).resolves.toMatchObject({
      finishReason: FinishReason.TRUNCATED,
    });

    vi.mocked(fetch).mockResolvedValueOnce(
      okJson({
        content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }],
        stop_reason: 'tool_use',
      }),
    );
    const toolResult = await client.complete({ prompt: 'p' });
    expect(toolResult.finishReason).toBe(FinishReason.TOOL_CALLS);
    expect(toolResult.toolCalls).toEqual([{ id: 't1', name: 'lookup', arguments: { q: 'x' } }]);
  });
});
