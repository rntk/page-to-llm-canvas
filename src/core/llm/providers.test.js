import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ProviderType,
  PROVIDER_TYPES,
  PROVIDER_DEFINITIONS,
  ServiceTier,
  ReasoningEffort,
  getProviderDefinition,
  isCompletionProvider,
  isDecisionProvider,
  normalizeProvider,
  sanitizeProvider,
  PROVIDERS_KEY,
} from './providers.js';

/** In-memory chrome.storage.local stub. */
function installFakeStorage(initial = {}) {
  const store = { ...initial };
  vi.stubGlobal('chrome', {
    runtime: { lastError: undefined },
    storage: {
      local: {
        get: (keys, cb) => {
          const key = Array.isArray(keys) ? keys[0] : keys;
          cb({ [key]: store[key] });
        },
        set: (items, cb) => {
          Object.assign(store, items);
          cb();
        },
      },
    },
  });
  return store;
}

async function freshProviders() {
  vi.resetModules();
  return import('./providers.js');
}

describe('provider definitions', () => {
  it('exposes a definition for every provider type', () => {
    for (const type of PROVIDER_TYPES) {
      expect(getProviderDefinition(type)).toBeTruthy();
    }
    expect(getProviderDefinition('nope')).toBeNull();
  });

  it('marks openai_comp as requiring a URL', () => {
    const def = getProviderDefinition(ProviderType.OPENAI_COMP);
    expect(def.requiresUrl).toBe(true);
    expect(PROVIDER_DEFINITIONS.find((d) => d.type === ProviderType.OPENAI).requiresUrl).toBe(
      false,
    );
  });

  it('defines Meta AI as a completion provider without a custom URL', () => {
    const def = getProviderDefinition(ProviderType.META_AI);
    expect(def).toMatchObject({
      type: 'meta_ai',
      displayName: 'Meta AI',
      defaultModel: 'muse-spark-1.3',
      requiresUrl: false,
      capability: 'completion',
    });
    expect(def.models).toEqual(['muse-spark-1.3', 'muse-ember-1.1', 'muse-wonder-1.0']);
    expect(isCompletionProvider({ type: ProviderType.META_AI })).toBe(true);
    expect(isDecisionProvider({ type: ProviderType.META_AI })).toBe(false);
  });
});

describe('normalizeProvider', () => {
  it('rejects unknown types', () => {
    expect(() => normalizeProvider({ type: 'bogus', name: 'x', model: 'm' })).toThrow(
      /Provider type/,
    );
  });

  it('rejects non-object input', () => {
    expect(() => normalizeProvider(null)).toThrow(/object/);
  });

  it('requires name and model', () => {
    expect(() => normalizeProvider({ type: 'openai', model: 'm' })).toThrow(/name/);
    expect(() => normalizeProvider({ type: 'openai', name: 'n' })).toThrow(/model/);
  });

  it('keeps per-task temperatures and drops the empty ones', () => {
    const entry = normalizeProvider({
      type: 'openai',
      name: 'n',
      model: 'm',
      temperatures: { summaries: '0.8', chat: 0, splitting: '' },
    });
    expect(entry.temperatures).toEqual({ summaries: 0.8, chat: 0 });
  });

  it('leaves temperatures unset when no field is filled in', () => {
    const entry = normalizeProvider({
      type: 'openai',
      name: 'n',
      model: 'm',
      temperatures: { summaries: '', chat: '', splitting: '' },
    });
    expect(entry.temperatures).toBeUndefined();
  });

  it('rejects an out-of-range temperature', () => {
    expect(() =>
      normalizeProvider({ type: 'openai', name: 'n', model: 'm', temperatures: { chat: '3' } }),
    ).toThrow(/Temperature \(chat\)/);
  });

  it('requires a url for openai_comp', () => {
    expect(() => normalizeProvider({ type: 'openai_comp', name: 'n', model: 'm' })).toThrow(/URL/);
  });

  it('generates an id when none is supplied and trims fields', () => {
    const entry = normalizeProvider({
      type: 'openai',
      name: '  OpenAI  ',
      model: '  gpt-4o ',
      token: ' sk-1 ',
    });
    expect(entry.id).toBeTruthy();
    expect(entry.name).toBe('OpenAI');
    expect(entry.model).toBe('gpt-4o');
    expect(entry.token).toBe('sk-1');
    expect(entry.url).toBeUndefined();
  });

  it('preserves a supplied id', () => {
    const entry = normalizeProvider({ id: 'fixed', type: 'openai', name: 'n', model: 'm' });
    expect(entry.id).toBe('fixed');
  });

  it('normalizes an optional context window and rejects invalid bounds', () => {
    expect(
      normalizeProvider({
        type: 'openai_comp',
        name: 'local',
        model: 'm',
        url: 'http://localhost:8989',
        contextWindowTokens: '8192',
      }).contextWindowTokens,
    ).toBe(8192);
    expect(
      normalizeProvider({ type: 'openai', name: 'n', model: 'm', contextWindowTokens: '' })
        .contextWindowTokens,
    ).toBeUndefined();
    expect(
      normalizeProvider({ type: 'openai', name: 'n', model: 'm', contextWindowTokens: 4096 })
        .contextWindowTokens,
    ).toBe(4096);
    expect(() =>
      normalizeProvider({ type: 'openai', name: 'n', model: 'm', contextWindowTokens: 1024 }),
    ).toThrow(/Context window/);
  });

  it('normalizes supported service tiers and rejects unsupported provider combinations', () => {
    expect(
      normalizeProvider({
        type: 'openai',
        name: 'n',
        model: 'm',
        serviceTier: ServiceTier.FLEX,
      }).serviceTier,
    ).toBe(ServiceTier.FLEX);
    expect(
      normalizeProvider({
        type: 'anthropic',
        name: 'n',
        model: 'claude-haiku-4-5',
        serviceTier: ServiceTier.PRIORITY,
      }).serviceTier,
    ).toBe(ServiceTier.PRIORITY);
    expect(() =>
      normalizeProvider({
        type: 'anthropic',
        name: 'n',
        model: 'claude-haiku-4-5',
        serviceTier: ServiceTier.FLEX,
      }),
    ).toThrow(/Service tier/);
    expect(() =>
      normalizeProvider({
        type: 'openai_comp',
        name: 'n',
        model: 'm',
        url: 'http://localhost:8989',
        serviceTier: ServiceTier.FLEX,
      }),
    ).toThrow(/Service tier/);
  });

  it('normalizes supported reasoning efforts for meta_ai and rejects invalid combinations', () => {
    expect(
      normalizeProvider({
        type: ProviderType.META_AI,
        name: 'Meta',
        model: 'muse-spark-1.3',
        reasoningEffort: ReasoningEffort.MEDIUM,
      }).reasoningEffort,
    ).toBe(ReasoningEffort.MEDIUM);
    expect(
      normalizeProvider({
        type: ProviderType.META_AI,
        name: 'Meta',
        model: 'muse-spark-1.3',
        reasoningEffort: '  ',
      }).reasoningEffort,
    ).toBeUndefined();
    expect(() =>
      normalizeProvider({
        type: ProviderType.META_AI,
        name: 'Meta',
        model: 'muse-spark-1.3',
        reasoningEffort: 'none',
      }),
    ).toThrow(/Reasoning effort/);
    expect(() =>
      normalizeProvider({
        type: ProviderType.META_AI,
        name: 'Meta',
        model: 'muse-spark-1.3',
        reasoningEffort: 'bogus',
      }),
    ).toThrow(/Reasoning effort/);
    expect(() =>
      normalizeProvider({
        type: ProviderType.OPENAI,
        name: 'OpenAI',
        model: 'gpt-4o',
        reasoningEffort: ReasoningEffort.HIGH,
      }),
    ).toThrow(/Reasoning effort/);
    expect(() =>
      normalizeProvider({
        type: ProviderType.META_AI,
        name: 'Meta',
        model: 'muse-spark-1.3',
        serviceTier: ServiceTier.FLEX,
      }),
    ).toThrow(/Service tier/);
  });

  it('sanitizes tokens for UI responses', () => {
    const safe = sanitizeProvider({
      id: 'p',
      type: 'openai',
      name: 'OpenAI',
      model: 'm',
      token: 'sk-1',
    });
    expect(safe.token).toBeUndefined();
    expect(safe.hasToken).toBe(true);
  });
});

describe('provider storage', () => {
  beforeEach(() => {
    installFakeStorage();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns empty state when nothing stored', async () => {
    const mod = await freshProviders();
    expect(await mod.getProvidersState()).toEqual({
      providers: [],
      activeId: null,
      splitterId: null,
      pageScanId: null,
    });
    expect(await mod.getActiveProvider()).toBeNull();
  });

  it('saves a provider and makes the first one active', async () => {
    const mod = await freshProviders();
    const saved = await mod.saveProvider({
      type: 'openai',
      name: 'A',
      model: 'gpt-4o',
      token: 'k',
    });
    const state = await mod.getProvidersState();
    expect(state.providers).toHaveLength(1);
    expect(state.activeId).toBe(saved.id);
    expect((await mod.getActiveProvider()).name).toBe('A');
  });

  it('uses a decision provider only once selected as topic splitter', async () => {
    const mod = await freshProviders();
    expect(await mod.getDecisionProvider()).toBeNull();
    const completion = await mod.saveProvider({
      type: 'openai',
      name: 'A',
      model: 'gpt-4o',
      token: 'k',
    });
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    expect(await mod.getDecisionProvider()).toBeNull();
    expect((await mod.setTopicSplitter(decision.id)).splitterId).toBe(decision.id);
    expect((await mod.getDecisionProvider()).id).toBe(decision.id);
    expect(mod.sanitizeProvidersState(await mod.getProvidersState()).splitterId).toBe(decision.id);
    expect((await mod.getActiveProvider()).name).toBe('A');

    await expect(mod.setTopicSplitter(completion.id)).rejects.toThrow(/Only decision/);
    await expect(mod.setTopicSplitter('nope')).rejects.toThrow(/Unknown provider/);
    expect((await mod.setTopicSplitter(null)).splitterId).toBeNull();
    expect(await mod.getDecisionProvider()).toBeNull();
  });

  it('clears the topic splitter when its provider is deleted', async () => {
    const mod = await freshProviders();
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    await mod.setTopicSplitter(decision.id);
    expect((await mod.deleteProvider(decision.id)).splitterId).toBeNull();
    expect(await mod.getDecisionProvider()).toBeNull();
  });

  it('selects the project chat page scan provider independently of the splitter', async () => {
    const mod = await freshProviders();
    expect(await mod.getPageScanProvider()).toBeNull();
    const completion = await mod.saveProvider({
      type: 'openai',
      name: 'A',
      model: 'gpt-4o',
      token: 'k',
    });
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    expect(await mod.getPageScanProvider()).toBeNull();
    const state = await mod.setPageScanProvider(decision.id);
    expect(state.pageScanId).toBe(decision.id);
    expect(state.splitterId).toBeNull();
    expect((await mod.getPageScanProvider()).id).toBe(decision.id);
    expect(await mod.getDecisionProvider()).toBeNull();
    expect(mod.sanitizeProvidersState(await mod.getProvidersState()).pageScanId).toBe(decision.id);

    await expect(mod.setPageScanProvider(completion.id)).rejects.toThrow(
      'Only decision providers can scan project pages',
    );
    await expect(mod.setPageScanProvider('nope')).rejects.toThrow(/Unknown provider/);
    expect((await mod.setPageScanProvider(null)).pageScanId).toBeNull();
    expect(await mod.getPageScanProvider()).toBeNull();
  });

  it('clears the page scan provider when it is deleted or re-saved as another type', async () => {
    const mod = await freshProviders();
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    await mod.setPageScanProvider(decision.id);
    await mod.saveProvider({ id: decision.id, type: 'openai', name: 'D', model: 'gpt-4o' });
    expect((await mod.getProvidersState()).pageScanId).toBeNull();

    const other = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Other',
      url: 'http://localhost:8081',
    });
    await mod.setPageScanProvider(other.id);
    expect((await mod.deleteProvider(other.id)).pageScanId).toBeNull();
    expect(await mod.getPageScanProvider()).toBeNull();
  });

  it('ignores a stored page scan id that is not a decision provider', async () => {
    installFakeStorage({
      [PROVIDERS_KEY]: {
        providers: [{ id: 'completion', type: 'openai', name: 'A', model: 'gpt-4o' }],
        activeId: 'completion',
        pageScanId: 'completion',
      },
    });
    const mod = await freshProviders();
    expect(await mod.getPageScanProvider()).toBeNull();
  });

  it('ignores a stored splitter id that is not a decision provider', async () => {
    installFakeStorage({
      [PROVIDERS_KEY]: {
        providers: [{ id: 'completion', type: 'openai', name: 'A', model: 'gpt-4o' }],
        activeId: 'completion',
        splitterId: 'completion',
      },
    });
    const mod = await freshProviders();
    expect(await mod.getDecisionProvider()).toBeNull();
  });

  it('keeps an entry of an unrecognized type, token included, when saving another provider', async () => {
    const future = { id: 'future', type: 'future_type', name: 'F', token: 'secret-token' };
    const store = installFakeStorage({
      [PROVIDERS_KEY]: { providers: [future], activeId: null, splitterId: null },
    });
    const mod = await freshProviders();

    const saved = await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o' });

    expect((await mod.getProvidersState()).providers.map((p) => p.id)).toEqual([saved.id]);
    expect(store[PROVIDERS_KEY].providers).toContainEqual(future);
    expect(store[PROVIDERS_KEY].providers).toHaveLength(2);

    await mod.setActiveProvider(saved.id);
    await mod.deleteProvider('nothing');
    expect(store[PROVIDERS_KEY].providers).toContainEqual(future);
  });

  it('clears the splitter when its provider is re-saved as a non-decision type', async () => {
    const store = installFakeStorage({
      [PROVIDERS_KEY]: {
        providers: [
          { id: 'split', type: 'llama_decision', name: 'S', url: 'http://localhost:8080' },
        ],
        activeId: null,
        splitterId: 'split',
      },
    });
    const mod = await freshProviders();

    await mod.saveProvider({ id: 'split', type: 'openai', name: 'S', model: 'gpt-4o' });

    expect(store[PROVIDERS_KEY].splitterId).toBeNull();
    expect(await mod.getDecisionProvider()).toBeNull();
  });

  it('does not activate a decision provider and activates the first completion provider', async () => {
    const mod = await freshProviders();
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    expect((await mod.getProvidersState()).activeId).toBeNull();

    const completion = await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o' });
    expect((await mod.getProvidersState()).activeId).toBe(completion.id);
    await expect(mod.setActiveProvider(decision.id)).rejects.toThrow(/Decision providers/);
    expect((await mod.getProvidersState()).activeId).toBe(completion.id);
  });

  it('serializes concurrent provider mutations without losing updates', async () => {
    const mod = await freshProviders();
    const first = await mod.saveProvider({
      id: 'first',
      type: 'openai',
      name: 'First',
      model: 'gpt-4o',
    });
    const second = await mod.saveProvider({
      id: 'second',
      type: 'anthropic',
      name: 'Second',
      model: 'claude-haiku-4-5',
    });

    await Promise.all([
      mod.deleteProvider(first.id),
      mod.setActiveProvider(second.id),
      mod.saveProvider({
        id: 'third',
        type: 'openai',
        name: 'Third',
        model: 'gpt-4o',
      }),
    ]);

    expect(await mod.getProvidersState()).toEqual({
      providers: [
        expect.objectContaining({ id: 'second' }),
        expect.objectContaining({ id: 'third' }),
      ],
      activeId: second.id,
      splitterId: null,
      pageScanId: null,
    });
  });

  it('updates an existing provider without changing active', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o', token: 'k1' });
    await mod.saveProvider({ type: 'anthropic', name: 'B', model: 'claude-haiku-4-5' });
    await mod.saveProvider({ id: a.id, type: 'openai', name: 'A2', model: 'gpt-4o' });
    const state = await mod.getProvidersState();
    expect(state.providers).toHaveLength(2);
    const updated = state.providers.find((p) => p.id === a.id);
    expect(updated.name).toBe('A2');
    expect(updated.token).toBe('k1');
    expect(state.activeId).toBe(a.id);
  });

  it('does not carry a token across provider type changes unless a new token is supplied', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o', token: 'k1' });
    await mod.saveProvider({
      id: a.id,
      type: 'openai_comp',
      name: 'Local',
      model: 'm',
      url: 'http://localhost:8989',
    });
    const updated = (await mod.getProvidersState()).providers[0];
    expect(updated.token).toBe('');
  });

  it('does not carry an openai_comp token when the base URL changes', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({
      type: 'openai_comp',
      name: 'Local',
      model: 'm',
      token: 'k1',
      url: 'http://localhost:8989',
    });
    await mod.saveProvider({
      id: a.id,
      type: 'openai_comp',
      name: 'Local',
      model: 'm',
      url: 'http://localhost:8990',
    });
    const updated = (await mod.getProvidersState()).providers[0];
    expect(updated.token).toBe('');
  });

  it('setActiveProvider switches the active id and rejects unknown ids', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({ type: 'openai', name: 'A', model: 'm' });
    const b = await mod.saveProvider({ type: 'anthropic', name: 'B', model: 'claude-haiku-4-5' });
    await mod.setActiveProvider(b.id);
    expect((await mod.getProvidersState()).activeId).toBe(b.id);
    await expect(mod.setActiveProvider('nope')).rejects.toThrow(/Unknown provider/);
    // a still exists
    expect((await mod.getProvidersState()).providers.find((p) => p.id === a.id)).toBeTruthy();
  });

  it('deleting the active provider clears the active id instead of switching vendors', async () => {
    const mod = await freshProviders();
    await mod.saveProvider({ type: 'openai', name: 'A', model: 'm' });
    const b = await mod.saveProvider({ type: 'anthropic', name: 'B', model: 'claude-haiku-4-5' });
    await mod.setActiveProvider(b.id);
    const state = await mod.deleteProvider(b.id);
    expect(state.providers).toHaveLength(1);
    expect(state.activeId).toBeNull();
    expect(await mod.getActiveProvider()).toBeNull();
  });

  it('deleting the active completion provider leaves no provider active', async () => {
    const mod = await freshProviders();
    const first = await mod.saveProvider({ type: 'openai', name: 'A', model: 'm' });
    const active = await mod.saveProvider({
      type: 'anthropic',
      name: 'B',
      model: 'claude-haiku-4-5',
    });
    const decision = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
    });
    await mod.setActiveProvider(active.id);

    const state = await mod.deleteProvider(active.id);
    expect(state.providers.map((provider) => provider.id)).toEqual([first.id, decision.id]);
    expect(state.activeId).toBeNull();
  });

  it('repairs a legacy stored decision active id to a completion provider', async () => {
    installFakeStorage({
      [PROVIDERS_KEY]: {
        providers: [
          { id: 'decision', type: 'llama_decision', name: 'Decisions', url: 'http://localhost' },
          { id: 'completion', type: 'openai', name: 'A', model: 'gpt-4o' },
        ],
        activeId: 'decision',
      },
    });
    const mod = await freshProviders();

    expect((await mod.getProvidersState()).activeId).toBe('completion');
    expect((await mod.getActiveProvider()).id).toBe('completion');
  });

  it('saving a provider after the active one was deleted does not auto-activate it', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({ type: 'openai', name: 'A', model: 'm' });
    const b = await mod.saveProvider({ type: 'anthropic', name: 'B', model: 'claude-haiku-4-5' });
    await mod.setActiveProvider(b.id);
    await mod.deleteProvider(b.id);
    await mod.saveProvider({ ...a, name: 'A renamed' });
    await mod.saveProvider({ type: 'anthropic', name: 'C', model: 'claude-haiku-4-5' });
    expect((await mod.getProvidersState()).activeId).toBeNull();
  });

  it('deleting the last provider clears the active id', async () => {
    const mod = await freshProviders();
    const a = await mod.saveProvider({ type: 'openai', name: 'A', model: 'm' });
    const state = await mod.deleteProvider(a.id);
    expect(state.providers).toHaveLength(0);
    expect(state.activeId).toBeNull();
  });

  it('listProviders returns the stored provider list', async () => {
    const mod = await freshProviders();
    await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o' });
    const providers = await mod.listProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0].name).toBe('A');
  });

  it('rejects storage read failures from chrome.runtime.lastError', async () => {
    vi.stubGlobal('chrome', {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get: (_keys, cb) => {
            chrome.runtime.lastError = { message: 'read failed' };
            cb({});
          },
          set: (_items, cb) => cb(),
        },
      },
    });
    const mod = await freshProviders();
    await expect(mod.getProvidersState()).rejects.toThrow('read failed');
  });

  it('rejects storage write failures from chrome.runtime.lastError', async () => {
    vi.stubGlobal('chrome', {
      runtime: { lastError: undefined },
      storage: {
        local: {
          get: (keys, cb) => {
            const key = Array.isArray(keys) ? keys[0] : keys;
            cb({ [key]: undefined });
          },
          set: (_items, cb) => {
            chrome.runtime.lastError = { message: 'write failed' };
            cb();
          },
        },
      },
    });
    const mod = await freshProviders();
    await expect(mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o' })).rejects.toThrow(
      'write failed',
    );
  });

  it('generates ids without crypto.randomUUID', async () => {
    const originalCrypto = globalThis.crypto;
    vi.stubGlobal('crypto', undefined);
    const mod = await freshProviders();
    const saved = await mod.saveProvider({ type: 'openai', name: 'A', model: 'gpt-4o' });
    expect(saved.id).toMatch(/^prov_/);
    vi.stubGlobal('crypto', originalCrypto);
  });

  it('drops corrupt stored entries and dangling active ids', async () => {
    installFakeStorage({
      [PROVIDERS_KEY]: {
        providers: [{ id: 'ok', type: 'openai' }, { id: 'bad', type: 'mystery' }, null],
        activeId: 'gone',
      },
    });
    const mod = await freshProviders();
    const state = await mod.getProvidersState();
    expect(state.providers.map((p) => p.id)).toEqual(['ok']);
    expect(state.activeId).toBeNull();
  });
});

describe('decision providers', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a server URL and an optional model, without sampling settings', () => {
    const entry = normalizeProvider({
      type: ProviderType.LLAMA_DECISION,
      name: 'Decisions',
      url: 'http://localhost:8080',
      temperatures: { chat: '0.8' },
    });
    expect(entry.model).toBe('');
    expect(entry.temperatures).toBeUndefined();
    expect(getProviderDefinition(entry.type).requiresUrl).toBe(true);
  });

  it.each(['', 'not a url', 'ftp://server', 'http://server?key=secret', 'http://server#fragment'])(
    'rejects invalid server URL %s',
    (url) => {
      expect(() =>
        normalizeProvider({ type: ProviderType.LLAMA_DECISION, name: 'Decisions', url }),
      ).toThrow();
    },
  );

  it('requires HTTPS to send a token to a non-localhost server', () => {
    const base = { type: ProviderType.LLAMA_DECISION, name: 'Decisions', token: 'secret' };
    expect(() => normalizeProvider({ ...base, url: 'http://remote.example' })).toThrow(
      /requires an HTTPS/,
    );
    expect(normalizeProvider({ ...base, url: 'https://remote.example' }).token).toBe('secret');
    expect(normalizeProvider({ ...base, url: 'http://localhost:8080' }).token).toBe('secret');
    expect(normalizeProvider({ ...base, url: 'http://remote.example', token: '' }).token).toBe('');
  });

  it('reads model and temperature rules from the capability field', () => {
    for (const definition of PROVIDER_DEFINITIONS) {
      expect(['completion', 'decision']).toContain(definition.capability);
    }
    expect(isCompletionProvider({ type: ProviderType.LLAMA_DECISION })).toBe(false);
    expect(isDecisionProvider({ type: ProviderType.LLAMA_DECISION })).toBe(true);
    expect(isCompletionProvider({ type: ProviderType.OPENAI_COMP })).toBe(true);
  });

  it('preserves a token for the same server and clears it when the server changes', async () => {
    installFakeStorage();
    const mod = await freshProviders();
    const saved = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Decisions',
      url: 'http://localhost:8080',
      token: 'secret',
    });
    const same = await mod.saveProvider({ ...saved, token: '' });
    expect(same.token).toBe('secret');
    const changed = await mod.saveProvider({ ...saved, url: 'http://localhost:8081', token: '' });
    expect(changed.token).toBe('');
    expect((await mod.getProvidersState()).providers[0].type).toBe('llama_decision');
  });

  it('defines Google Decisions API as a decision provider without a custom URL', () => {
    const def = getProviderDefinition(ProviderType.GOOGLE_DECISION);
    expect(def).toMatchObject({
      type: 'google_decision',
      displayName: 'Google Decisions API',
      models: ['gemini-decision-2', 'gemini-decision-1'],
      defaultModel: 'gemini-decision-2',
      requiresUrl: false,
      capability: 'decision',
    });
    expect(isDecisionProvider({ type: ProviderType.GOOGLE_DECISION })).toBe(true);
    expect(isCompletionProvider({ type: ProviderType.GOOGLE_DECISION })).toBe(false);
  });

  it('normalizes Google Decisions API with a required model, no URL, and no sampling settings', () => {
    const entry = normalizeProvider({
      type: ProviderType.GOOGLE_DECISION,
      name: 'Google Decisions',
      model: 'gemini-decision-2',
      token: 'AIza-secret',
      url: 'https://previous-provider.example',
      temperatures: { chat: '0.5' },
    });
    expect(entry).toMatchObject({
      type: 'google_decision',
      name: 'Google Decisions',
      model: 'gemini-decision-2',
      token: 'AIza-secret',
      url: undefined,
      temperatures: undefined,
    });

    expect(() =>
      normalizeProvider({
        type: ProviderType.GOOGLE_DECISION,
        name: 'Google Decisions',
        token: 'AIza-secret',
      }),
    ).toThrow(/model/);

    expect(() =>
      normalizeProvider({
        type: ProviderType.GOOGLE_DECISION,
        name: 'Google Decisions',
        model: 'gemini-decision-2',
        serviceTier: ServiceTier.FLEX,
      }),
    ).toThrow(/Service tier/);

    expect(() =>
      normalizeProvider({
        type: ProviderType.GOOGLE_DECISION,
        name: 'Google Decisions',
        model: 'gemini-decision-2',
        reasoningEffort: ReasoningEffort.MEDIUM,
      }),
    ).toThrow(/Reasoning effort/);
  });

  it('requires a Google Decisions key on creation and type changes and retains it on edits', async () => {
    installFakeStorage();
    const mod = await freshProviders();
    const google = {
      type: 'google_decision',
      name: 'Google Decisions',
      model: 'gemini-decision-2',
    };
    await expect(mod.saveProvider({ ...google, token: ' ' })).rejects.toThrow(/API key/);

    const previous = await mod.saveProvider({
      type: 'llama_decision',
      name: 'Custom Decisions',
      url: 'https://previous-provider.example',
      token: 'previous-key',
    });
    const switched = { ...google, id: previous.id, url: previous.url };
    await expect(mod.saveProvider(switched)).rejects.toThrow(/API key/);
    expect((await mod.listProviders())[0]).toEqual(previous);

    const saved = await mod.saveProvider({ ...switched, token: 'google-key' });
    expect(saved.url).toBeUndefined();
    const edited = await mod.saveProvider({ ...saved, name: 'Renamed', token: '' });
    expect(edited.token).toBe('google-key');
  });

  it('assigns Google Decisions API to splitter/page scan roles and rejects it as active completion', async () => {
    installFakeStorage();
    const mod = await freshProviders();
    const saved = await mod.saveProvider({
      type: 'google_decision',
      name: 'Google Decisions',
      model: 'gemini-decision-2',
      token: 'AIza-secret',
    });
    expect((await mod.setTopicSplitter(saved.id)).splitterId).toBe(saved.id);
    expect((await mod.setPageScanProvider(saved.id)).pageScanId).toBe(saved.id);
    await expect(mod.setActiveProvider(saved.id)).rejects.toThrow(/Decision providers/);
  });
});
