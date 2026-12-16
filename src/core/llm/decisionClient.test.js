import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DecisionClient,
  GOOGLE_DECISIONS_API_URL,
  GoogleDecisionClient,
  choice,
  createDecisionClient,
} from './decisionClient.js';

const okJson = (value) => ({ ok: true, json: async () => value });
const question = () => choice('Split here?', { split: null, continue: 'Same topic' });
afterEach(() => vi.useRealTimers());

describe('choice', () => {
  it('builds a choice question without flattening instructions', () => {
    expect(choice({ text: 'Route this' }, { returns: null, billing: 'Payments' })).toEqual({
      type: 'choice',
      instructions: { text: 'Route this' },
      criteria: { returns: null, billing: 'Payments' },
    });
  });

  it('accepts structured option descriptions', () => {
    const criteria = { split: { what: 'New section', includes: ['a heading'] }, other: ['x'] };
    expect(choice('?', criteria).criteria).toEqual(criteria);
  });

  it('rejects empty, array, or invalid descriptions', () => {
    for (const criteria of [{}, ['a', 'b'], { bad: 2 }, { '': null }, null]) {
      expect(() => choice('?', criteria)).toThrow();
    }
  });
});

describe('DecisionClient', () => {
  it('preserves Retry-After for the reusable decision executor', async () => {
    const transport = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => 'busy',
      headers: { get: (name) => (name === 'Retry-After' ? '7' : null) },
    });
    await expect(
      new DecisionClient({ transport }).decide('state', { ok: question() }),
    ).rejects.toMatchObject({ status: 429, retryAfterMs: 7000 });
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each(['http://localhost:8080/proxy', 'http://localhost:8080/proxy/v1/'])(
    'normalizes %s and sends the decision wire format',
    async (baseUrl) => {
      const response = {
        answers: { ok: { choice: 'split' } },
        model: 'test',
        usage: { total_tokens: 12 },
      };
      const transport = vi.fn().mockResolvedValue(okJson(response));
      const client = new DecisionClient({ baseUrl, model: 'default', apiKey: 'secret', transport });
      const questions = { ok: question() };
      const result = await client.decide({ text: 'Example' }, questions, { model: 'override' });
      expect(result).toBe(response);
      const [url, options] = transport.mock.calls[0];
      expect(url).toBe('http://localhost:8080/proxy/v1/systemone');
      expect(options.method).toBe('POST');
      expect(options.headers.Authorization).toBe('Bearer secret');
      expect(JSON.parse(options.body)).toEqual({
        state: { text: 'Example' },
        questions,
        model: 'override',
      });
    },
  );

  it('reports provider, model, sizes, and usage to the metrics collector', async () => {
    const response = {
      answers: { ok: { choice: 'split' } },
      model: 'served-model',
      usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 },
    };
    const transport = vi.fn().mockResolvedValue(okJson(response));
    const client = new DecisionClient({ baseUrl: 'http://localhost:8080', transport });
    const metricsCollector = vi.fn();

    await client.decide('state', { ok: question() }, { metricsCollector });

    expect(metricsCollector).toHaveBeenCalledWith({
      provider: 'llama_decision',
      model: 'served-model',
      requestChars: transport.mock.calls[0][1].body.length,
      responseChars: JSON.stringify(response).length,
      usage: { inputTokens: 40, outputTokens: 2, totalTokens: 42 },
    });
  });

  it('maps TypeSafe API usage field names', async () => {
    const response = { answers: {}, usage: { input_tokens: 30, output_tokens: 0 } };
    const transport = vi.fn().mockResolvedValue(okJson(response));
    const client = new DecisionClient({ baseUrl: 'http://localhost:8080', transport });
    const metricsCollector = vi.fn();

    await client.decide('state', { ok: question() }, { metricsCollector });

    expect(metricsCollector.mock.calls[0][0].usage).toEqual({ inputTokens: 30, outputTokens: 0 });
  });

  it('omits unset model and credentials', async () => {
    const transport = vi.fn().mockResolvedValue(okJson({ answers: {} }));
    await new DecisionClient({ transport }).decide('state', { ok: question() });
    expect(JSON.parse(transport.mock.calls[0][1].body)).not.toHaveProperty('model');
    expect(transport.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
  });

  it('retains HTTP status, original body, and parsed server error', async () => {
    const body = '{"error":"model unavailable"}';
    const transport = vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => body });
    await expect(
      new DecisionClient({ transport }).decide('state', { ok: question() }),
    ).rejects.toMatchObject({
      status: 503,
      body,
      response: { error: 'model unavailable' },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('logs the raw request and response only when verbose logs are enabled', async () => {
    const response = { answers: { ok: { choice: 'split' } }, extra: 'kept' };
    const logger = { info: vi.fn() };
    const transport = vi.fn().mockResolvedValue(okJson(response));
    const client = new DecisionClient({ transport, logger, apiKey: 'secret', model: 'm' });

    await client.decide('state', { ok: question() });
    expect(logger.info).not.toHaveBeenCalled();

    await client.decide('state', { ok: question() }, { verboseLogs: true });
    expect(logger.info).toHaveBeenCalledWith('request:', {
      endpoint: 'http://localhost:8080/v1/systemone',
      method: 'POST',
      body: { state: 'state', questions: { ok: question() }, model: 'm' },
    });
    expect(logger.info).toHaveBeenCalledWith('raw response data:', response);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret');
  });

  it('logs the raw HTTP error body when verbose logs are enabled', async () => {
    const logger = { info: vi.fn() };
    const body = '{"error":"model unavailable"}';
    const transport = vi.fn().mockResolvedValue({ ok: false, status: 503, text: async () => body });
    await expect(
      new DecisionClient({ transport, logger }).decide(
        'state',
        { ok: question() },
        { verboseLogs: true },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(logger.info).toHaveBeenCalledWith('raw error response:', {
      endpoint: 'http://localhost:8080/v1/systemone',
      status: 503,
      body,
    });
  });

  it.each([null, [], {}, { answers: [] }])(
    'rejects malformed decision response %j',
    async (response) => {
      const client = new DecisionClient({ transport: vi.fn().mockResolvedValue(okJson(response)) });
      await expect(client.decide('state', { ok: question() })).rejects.toThrow(/response/i);
    },
  );

  it('reports invalid JSON and propagates network errors', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => {
          throw new SyntaxError('bad json');
        },
      })
      .mockRejectedValueOnce(new Error('network down'));
    const client = new DecisionClient({ transport });
    await expect(client.decide('state', { ok: question() })).rejects.toThrow('invalid JSON');
    await expect(client.decide('state', { ok: question() })).rejects.toThrow('network down');
  });

  it('validates questions before making a request', async () => {
    const transport = vi.fn();
    const client = new DecisionClient({ transport });
    for (const questions of [{}, [], { '': {} }, { bad: [] }]) {
      await expect(client.decide('state', questions)).rejects.toThrow(/Questions/);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects unsafe token transport and invalid URLs or timeouts', () => {
    expect(
      () => new DecisionClient({ baseUrl: 'http://remote.example', apiKey: 'secret' }),
    ).toThrow(/requires an HTTPS/);
    expect(
      () => new DecisionClient({ baseUrl: 'http://127.0.0.1:8080', apiKey: 'secret' }),
    ).not.toThrow();
    for (const baseUrl of ['ftp://server', 'http://server?key=secret', 'http://server#fragment']) {
      expect(() => new DecisionClient({ baseUrl })).toThrow();
    }
    for (const timeout of [0, -1, NaN, Infinity, true]) {
      expect(() => new DecisionClient({ timeout })).toThrow(/Timeout/);
    }
  });

  it('honors caller cancellation and cleans up its timeout', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const caller = new AbortController();
    const pending = new DecisionClient({ transport }).decide(
      'state',
      { ok: question() },
      { signal: caller.signal },
    );
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    caller.abort();
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out each request and avoids sending already aborted requests', async () => {
    vi.useFakeTimers();
    const transport = vi.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const client = new DecisionClient({ transport, timeout: 0.1 });
    const assertion = expect(client.decide('state', { ok: question() })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
    const caller = new AbortController();
    caller.abort();
    await expect(
      client.decide('state', { ok: question() }, { signal: caller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('GoogleDecisionClient', () => {
  it('posts to Google Decisions API v1beta with x-goog-api-key and serialized JSON state/criteria', async () => {
    const response = {
      answers: {
        gap_1: {
          type: 'choice',
          choice: 'split',
          probabilities: { split: 0.85, continue: 0.15 },
          confidence: 0.85,
        },
      },
      usage: {
        total_input_tokens: 120,
        input_tokens_by_modality: [{ modality: 'text', tokens: 120 }],
        total_output_tokens: 0,
        total_tokens: 120,
      },
    };
    const transport = vi.fn().mockResolvedValue(okJson(response));
    const client = new GoogleDecisionClient({
      apiKey: 'AIza-test-key',
      model: 'gemini-decision-2',
      transport,
    });
    const metricsCollector = vi.fn();
    const structuredChoice = choice('Does this start a new section?', {
      split: { what: 'Starts a new topic', includes: ['heading'] },
      continue: null,
    });

    const result = await client.decide(
      { sentences: [{ id: 1, text: 'Hello' }] },
      { gap_1: structuredChoice },
      { metricsCollector },
    );

    expect(result).toEqual(response);
    const [url, options] = transport.mock.calls[0];
    expect(url).toBe(GOOGLE_DECISIONS_API_URL);
    expect(options.method).toBe('POST');
    expect(options.headers['x-goog-api-key']).toBe('AIza-test-key');
    expect(options.headers.Authorization).toBeUndefined();
    expect(JSON.parse(options.body)).toEqual({
      model: 'gemini-decision-2',
      input: JSON.stringify({ sentences: [{ id: 1, text: 'Hello' }] }),
      questions: {
        gap_1: {
          type: 'choice',
          instructions: 'Does this start a new section?',
          criteria: {
            split: JSON.stringify({ what: 'Starts a new topic', includes: ['heading'] }),
            continue: '',
          },
        },
      },
    });
    expect(metricsCollector).toHaveBeenCalledWith({
      provider: 'google_decision',
      model: 'gemini-decision-2',
      requestChars: options.body.length,
      responseChars: JSON.stringify(response).length,
      usage: { inputTokens: 120, outputTokens: 0, totalTokens: 120 },
    });
  });

  it('passes string and multimodal Content/Content[] inputs and noul/score questions through', async () => {
    const response = {
      answers: {
        is_defect: { type: 'noul', noul: 0.94, confidence: 0.94 },
        severity: {
          type: 'score',
          score: 1.5,
          legend: { 0: 'Low', 1: 'Medium', 2: 'High' },
          probabilities: { 0: 0.0, 1: 0.5, 2: 0.5 },
          confidence: 0.7,
        },
      },
    };
    const transport = vi.fn().mockResolvedValue(okJson(response));
    const client = new GoogleDecisionClient({ apiKey: 'AIza-key', transport });

    await client.decide('Item arrived cracked', {
      is_defect: { type: 'noul', instructions: 'Damaged?' },
      severity: { type: 'score', instructions: 'How severe?', criteria: ['Low', 'Medium', 'High'] },
    });
    expect(JSON.parse(transport.mock.calls[0][1].body).input).toBe('Item arrived cracked');

    const blockInput = { type: 'document', data: 'base64', mime_type: 'application/pdf' };
    await client.decide(blockInput, { is_defect: { type: 'noul', instructions: 'Damaged?' } });
    expect(JSON.parse(transport.mock.calls[1][1].body).input).toEqual(blockInput);

    const blocksInput = [
      { type: 'text', text: 'Photo:' },
      { type: 'image', data: 'img', mime_type: 'image/png', resolution: 'low' },
    ];
    await client.decide(blocksInput, {
      is_defect: { type: 'noul', instructions: [{ type: 'text', text: 'Damaged?' }] },
    });
    expect(JSON.parse(transport.mock.calls[2][1].body).input).toEqual(blocksInput);
    expect(JSON.parse(transport.mock.calls[2][1].body).questions.is_defect.instructions).toEqual([
      { type: 'text', text: 'Damaged?' },
    ]);
  });

  it('sanitizes invalid question and option keys and restores original keys in answers', async () => {
    const transport = vi.fn().mockImplementation(async (_url, { body }) => {
      const parsed = JSON.parse(body);
      const wireQKey = Object.keys(parsed.questions)[0];
      const wireOptKeys = Object.keys(parsed.questions[wireQKey].criteria);
      return okJson({
        answers: {
          [wireQKey]: {
            type: 'choice',
            choice: wireOptKeys[0],
            probabilities: { [wireOptKeys[0]]: 0.9, [wireOptKeys[1]]: 0.1 },
            confidence: 0.9,
          },
        },
      });
    });
    const client = new GoogleDecisionClient({ apiKey: 'AIza-key', transport });
    const result = await client.decide('Hello', {
      'bad.question key!': choice('Pick one', {
        ' leading space': 'First',
        'has\ttab': 'Second',
      }),
    });

    const sent = JSON.parse(transport.mock.calls[0][1].body);
    const [wireQKey] = Object.keys(sent.questions);
    expect(wireQKey).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(Object.keys(sent.questions[wireQKey].criteria)).toEqual(['leading space', 'has tab']);
    expect(result.answers['bad.question key!']).toEqual({
      type: 'choice',
      choice: ' leading space',
      probabilities: { ' leading space': 0.9, 'has\ttab': 0.1 },
      confidence: 0.9,
    });
  });

  it('preserves reserved keys in question, choice, and restored answer maps', async () => {
    const answer = {
      type: 'choice',
      choice: '__proto__',
      probabilities: { ['__proto__']: 0.9, 'needs trim': 0.1 },
    };
    const transport = vi.fn().mockResolvedValue(okJson({ answers: { ['__proto__']: answer } }));
    const client = new GoogleDecisionClient({ apiKey: 'test-key', transport });

    const result = await client.decide('Hello', {
      ['__proto__']: choice('Pick one', { ['__proto__']: 'First', ' needs trim': 'Second' }),
    });

    const { questions } = JSON.parse(transport.mock.calls[0][1].body);
    expect(Object.keys(questions)).toEqual(['__proto__']);
    expect(Object.keys(questions['__proto__'].criteria)).toEqual(['__proto__', 'needs trim']);
    expect(Object.keys(result.answers)).toEqual(['__proto__']);
    expect(result.answers['__proto__']).toEqual({
      ...answer,
      probabilities: { ['__proto__']: 0.9, ' needs trim': 0.1 },
    });
    expect(Object.keys(result.answers['__proto__'].probabilities)).toContain('__proto__');
  });

  it('trims truncated option keys before resolving collisions', async () => {
    const short = 'a'.repeat(127);
    const long = `${short} topic`;
    const transport = vi.fn().mockResolvedValue(okJson({ answers: {} }));
    const client = new GoogleDecisionClient({ apiKey: 'test-key', transport });

    await client.decide('Hello', {
      topic: choice('Pick one', { [short]: 'First', [long]: 'Second' }),
    });

    const { questions } = JSON.parse(transport.mock.calls[0][1].body);
    expect(Object.keys(questions.topic.criteria)).toEqual([short, `${short.slice(0, 126)}_2`]);
  });

  it('preserves HTTP error status, Retry-After, and parsed Google error payload', async () => {
    const body = '{"error":{"code":"safety","message":"Blocked"}}';
    const transport = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => body,
      headers: { get: (name) => (name === 'Retry-After' ? '5' : null) },
    });
    const client = new GoogleDecisionClient({ apiKey: 'AIza-key', transport });
    await expect(
      client.decide('unsafe', { ok: { type: 'noul', instructions: 'Safe?' } }),
    ).rejects.toMatchObject({
      message: expect.stringContaining('Google Decisions API returned HTTP 400'),
      status: 400,
      retryAfterMs: 5000,
      body,
      response: { error: { code: 'safety', message: 'Blocked' } },
    });
  });

  it('logs raw request/response/error only when verboseLogs is true and never leaks apiKey', async () => {
    const logger = { info: vi.fn() };
    const response = { answers: { ok: { type: 'noul', noul: 0.8, confidence: 0.8 } } };
    const transport = vi
      .fn()
      .mockResolvedValueOnce(okJson(response))
      .mockResolvedValueOnce(okJson(response))
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => '{"error":"quota"}' });
    const client = new GoogleDecisionClient({ apiKey: 'AIza-secret-token', transport, logger });

    await client.decide('text', { ok: { type: 'noul', instructions: 'Yes?' } });
    expect(logger.info).not.toHaveBeenCalled();

    await client.decide(
      'text',
      { ok: { type: 'noul', instructions: 'Yes?' } },
      { verboseLogs: true },
    );
    expect(logger.info).toHaveBeenCalledWith('request:', {
      endpoint: GOOGLE_DECISIONS_API_URL,
      method: 'POST',
      body: {
        model: 'gemini-decision-2',
        input: 'text',
        questions: { ok: { type: 'noul', instructions: 'Yes?' } },
      },
    });
    expect(logger.info).toHaveBeenCalledWith('raw response data:', response);

    await expect(
      client.decide('text', { ok: { type: 'noul', instructions: 'Yes?' } }, { verboseLogs: true }),
    ).rejects.toMatchObject({ status: 429 });
    expect(logger.info).toHaveBeenCalledWith('raw error response:', {
      endpoint: GOOGLE_DECISIONS_API_URL,
      status: 429,
      body: '{"error":"quota"}',
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('AIza-secret-token');
  });

  it('validates apiKey, model, HTTPS URL, timeout, empty input, and questions', async () => {
    expect(() => new GoogleDecisionClient({ apiKey: '' })).toThrow(/API key/);
    expect(() => new GoogleDecisionClient({ apiKey: 'k', baseUrl: 'http://remote.example' })).toThrow(
      /HTTPS/,
    );
    expect(() => new GoogleDecisionClient({ apiKey: 'k', timeout: 0 })).toThrow(/Timeout/);

    const transport = vi.fn();
    const client = new GoogleDecisionClient({ apiKey: 'k', model: '', transport });
    await expect(
      client.decide('text', { ok: { type: 'noul', instructions: '?' } }),
    ).rejects.toThrow(/requires a model/);
    await expect(
      client.decide('', { ok: { type: 'noul', instructions: '?' } }, { model: 'gemini-decision-2' }),
    ).rejects.toThrow(/cannot be empty/);
    await expect(
      client.decide(null, { ok: { type: 'noul', instructions: '?' } }, { model: 'gemini-decision-2' }),
    ).rejects.toThrow(/cannot be empty/);
    await expect(
      client.decide('text', {}, { model: 'gemini-decision-2' }),
    ).rejects.toThrow(/Questions/);
    expect(transport).not.toHaveBeenCalled();
  });

  it('normalizes custom baseUrl endpoints', () => {
    expect(
      new GoogleDecisionClient({ apiKey: 'k', baseUrl: 'https://proxy.example' }).endpointUrl,
    ).toBe('https://proxy.example/v1beta/decisions');
    expect(
      new GoogleDecisionClient({ apiKey: 'k', baseUrl: 'https://proxy.example/v1beta/' }).endpointUrl,
    ).toBe('https://proxy.example/v1beta/decisions');
    expect(
      new GoogleDecisionClient({
        apiKey: 'k',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      }).endpointUrl,
    ).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
  });
});

describe('createDecisionClient', () => {
  it('instantiates GoogleDecisionClient or DecisionClient by provider type', () => {
    const google = createDecisionClient({
      type: 'google_decision',
      token: 'AIza-key',
      model: 'gemini-decision-1',
      url: 'https://previous-provider.example',
    });
    expect(google).toBeInstanceOf(GoogleDecisionClient);
    expect(google.model).toBe('gemini-decision-1');
    expect(google.endpointUrl).toBe(GOOGLE_DECISIONS_API_URL);

    const llama = createDecisionClient({
      type: 'llama_decision',
      url: 'http://localhost:8080',
      token: 'secret',
      model: 'qwen',
    });
    expect(llama).toBeInstanceOf(DecisionClient);
    expect(llama.baseUrl).toBe('http://localhost:8080/v1');

    expect(() => createDecisionClient({ type: 'openai', token: 'sk' })).toThrow(/Unsupported/);
    expect(() => createDecisionClient(null)).toThrow(/required/);
  });
});
