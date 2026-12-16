import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  PROVIDER_DEFINITIONS,
  ProviderType,
  REASONING_EFFORT_DEFINITIONS,
  SERVICE_TIER_DEFINITIONS,
  getProviderDefinition,
  isCompletionProvider,
  isDecisionProvider,
} from '../core/llm/providers.js';
import {
  PIPELINE_MIN_CONTEXT_WINDOW_TOKENS,
  PROVIDER_MAX_CONTEXT_WINDOW_TOKENS,
} from '../core/settings/llmBudgets.js';
import {
  PROVIDER_MAX_TEMPERATURE,
  PROVIDER_MIN_TEMPERATURE,
  TEMPERATURE_TASK_DEFINITIONS,
} from '../core/llm/temperatures.js';
import { MSG } from '../shared/runtime/messages.js';
import {
  tokenWipeWarning,
  createEmptyProviderForm,
  providerToForm,
  updateProviderFormField,
  updateProviderFormTemperature,
  updateProviderFormType,
} from './optionsLogic.js';
import { listProviders, sendMessage } from './optionsApi.js';

function providerTypeLabel(type) {
  return getProviderDefinition(type)?.displayName || type;
}

export function ProvidersSection() {
  const [providers, setProviders] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [splitterId, setSplitterId] = useState(null);
  const [pageScanId, setPageScanId] = useState(null);
  const [form, setForm] = useState(() => createEmptyProviderForm());
  const [error, setError] = useState('');
  const [isFormOpen, setIsFormOpen] = useState(false);
  // Separate from `error`: a failed load must not render as "No providers
  // configured yet", which would make stored API keys look lost.
  const [loadError, setLoadError] = useState(null);
  // Snapshot of the form as it was opened; used to detect unsaved edits.
  const [baselineForm, setBaselineForm] = useState(() => createEmptyProviderForm());
  const [saving, setSaving] = useState(false);
  // Synchronous guard: state updates are not visible to a second submit event
  // dispatched before the next render.
  const savingRef = useRef(false);

  const applyProviders = useCallback((next) => {
    if (next.providers) {
      setProviders(next.providers);
      setActiveId(next.activeId);
      setSplitterId(next.splitterId ?? null);
      setPageScanId(next.pageScanId ?? null);
      setLoadError(null);
    } else {
      setLoadError(next.error || 'Failed to load providers');
    }
  }, []);

  const load = useCallback(async () => {
    applyProviders(await listProviders());
  }, [applyProviders]);

  useEffect(() => {
    let isCurrent = true;

    async function loadInitialProviders() {
      const next = await listProviders();
      if (isCurrent) applyProviders(next);
    }

    void loadInitialProviders();
    return () => {
      isCurrent = false;
    };
  }, [applyProviders]);

  const def = getProviderDefinition(form.type);
  const requiresUrl = !!def?.requiresUrl;
  const isDecision = def?.capability === 'decision';
  const isModelOptional = !!def?.modelOptional;
  const decisionProviders = providers.filter(isDecisionProvider);
  const serviceTiers = SERVICE_TIER_DEFINITIONS[form.type] || [];
  const reasoningEfforts = REASONING_EFFORT_DEFINITIONS[form.type] || [];
  const isEditing = !!form.id;
  const editingProvider = isEditing ? providers.find((provider) => provider.id === form.id) : null;

  const onTypeChange = (type) => {
    const nextDef = getProviderDefinition(type);
    setForm((current) => updateProviderFormType(current, type, nextDef?.defaultModel || ''));
  };

  const setField = (key) => (event) => {
    const value = event.target.value;
    setForm((current) => updateProviderFormField(current, key, value));
  };

  const setTemperature = (task) => (event) => {
    const value = event.target.value;
    setForm((current) => updateProviderFormTemperature(current, task, value));
  };

  const submit = async (event) => {
    event.preventDefault();
    if (savingRef.current) return;
    setError('');
    const wipeWarning = tokenWipeWarning(editingProvider, form);
    if (wipeWarning && !confirm(wipeWarning)) {
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const response = await sendMessage({ type: MSG.saveProvider, provider: { ...form } });
      if (!response || !response.ok) {
        setError((response && response.error) || 'Failed to save provider');
        return;
      }
      const emptyForm = createEmptyProviderForm();
      setForm(emptyForm);
      setBaselineForm(emptyForm);
      setIsFormOpen(false);
    } finally {
      // The guard is only ever set synchronously before the await above.
      // eslint-disable-next-line require-atomic-updates
      savingRef.current = false;
      setSaving(false);
    }
    await load();
  };

  const isDirty = isFormOpen && JSON.stringify(form) !== JSON.stringify(baselineForm);

  const confirmDiscard = () => !isDirty || confirm('Discard unsaved changes to this provider?');

  const openForm = (nextForm) => {
    setError('');
    setForm(nextForm);
    setBaselineForm(nextForm);
    setIsFormOpen(true);
  };

  const edit = (provider) => {
    if (!confirmDiscard()) return;
    openForm(providerToForm(provider));
  };

  const add = () => {
    if (!confirmDiscard()) return;
    openForm(createEmptyProviderForm());
  };

  const cancel = () => {
    setForm(createEmptyProviderForm());
    setError('');
    setIsFormOpen(false);
  };

  const remove = async (id) => {
    const message =
      id === activeId
        ? 'Delete the active provider? No provider will be active until you choose another one.'
        : 'Delete this provider?';
    if (!confirm(message)) return;
    setError('');
    const response = await sendMessage({ type: MSG.deleteProvider, id });
    if (!response || !response.ok) {
      setError((response && response.error) || 'Failed to delete provider');
      return;
    }
    if (form.id === id) cancel();
    await load();
  };

  const activate = async (id) => {
    setError('');
    const response = await sendMessage({ type: MSG.setActiveProvider, id });
    if (!response || !response.ok) {
      setError((response && response.error) || 'Failed to set active provider');
      return;
    }
    await load();
  };

  const chooseSplitter = async (id) => {
    setError('');
    const response = await sendMessage({ type: MSG.setTopicSplitter, id: id || null });
    if (!response || !response.ok) {
      setError((response && response.error) || 'Failed to set topic splitter');
      return;
    }
    await load();
  };

  const choosePageScan = async (id) => {
    setError('');
    const response = await sendMessage({ type: MSG.setPageScanProvider, id: id || null });
    if (!response || !response.ok) {
      setError((response && response.error) || 'Failed to set project chat page scan provider');
      return;
    }
    await load();
  };

  return (
    <section className="section">
      <div className="section-heading">
        <div>
          <h2>LLM Providers</h2>
          <div className="note">
            The pipeline uses the <strong>active</strong> provider. It will not run until one is
            configured.
          </div>
        </div>
        <button type="button" onClick={add} disabled={isFormOpen && !isEditing}>
          Add provider
        </button>
      </div>

      {error && !isFormOpen ? <div className="form-error form-error--stacked">{error}</div> : null}
      {loadError && providers.length > 0 ? (
        <div className="form-error form-error--stacked">
          Couldn&apos;t refresh providers: {loadError}{' '}
          <button type="button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : null}
      {loadError && providers.length === 0 ? (
        <div className="form-error">
          Couldn&apos;t load providers: {loadError}
          <div>
            <button type="button" onClick={() => void load()}>
              Retry
            </button>
          </div>
        </div>
      ) : providers.length === 0 ? (
        <div className="empty">No providers configured yet.</div>
      ) : (
        <>
          {!activeId && providers.some(isCompletionProvider) ? (
            <div className="form-error">
              No active provider. Select one below to enable completions.
            </div>
          ) : null}
          <table>
            <thead>
              <tr>
                <th className="active-cell">Active</th>
                <th>Name</th>
                <th>Type</th>
                <th>Model</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((provider) => (
                <tr key={provider.id}>
                  <td className="active-cell">
                    {isCompletionProvider(provider) ? (
                      <input
                        type="radio"
                        name="active-provider"
                        checked={provider.id === activeId}
                        onChange={() => activate(provider.id)}
                        aria-label={`Set ${provider.name} active`}
                      />
                    ) : null}
                  </td>
                  <td>
                    {provider.name}{' '}
                    {provider.id === activeId ? <span className="badge">Active</span> : null}
                  </td>
                  <td>{providerTypeLabel(provider.type)}</td>
                  <td className="mono">
                    {provider.model || 'Server default'}
                    {provider.serviceTier ? (
                      <span className="badge">{provider.serviceTier}</span>
                    ) : null}
                    {provider.reasoningEffort ? (
                      <span className="badge">{provider.reasoningEffort}</span>
                    ) : null}
                  </td>
                  <td>
                    <button type="button" onClick={() => edit(provider)}>
                      Edit
                    </button>{' '}
                    <button className="danger" type="button" onClick={() => remove(provider.id)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {decisionProviders.length ? (
        <div className="provider-assignments">
          <div className="provider-assignment">
            <label htmlFor="topic-splitter">Topic splitter</label>
            <select
              id="topic-splitter"
              value={splitterId || ''}
              onChange={(event) => chooseSplitter(event.target.value)}
            >
              <option value="">Completion LLM</option>
              {decisionProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
          </div>

          <div className="provider-assignment">
            <label htmlFor="page-scan-provider">Project chat page scan</label>
            <select
              id="page-scan-provider"
              aria-describedby="page-scan-provider-note"
              value={pageScanId || ''}
              onChange={(event) => choosePageScan(event.target.value)}
            >
              <option value="">Completion LLM</option>
              {decisionProviders.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>
            <div id="page-scan-provider-note" className="note">
              The project chat checks each page for relevance to the question before answering; a
              decision provider does this with typed relevance questions instead of LLM calls.
            </div>
          </div>
        </div>
      ) : null}

      {isFormOpen ? (
        <form className="provider-form" onSubmit={submit}>
          <div className="field">
            <label htmlFor="provider-name">Name</label>
            <input
              id="provider-name"
              type="text"
              value={form.name}
              onChange={setField('name')}
              placeholder="My OpenAI key"
            />
          </div>

          <div className="field">
            <label htmlFor="provider-type">Type</label>
            <select
              id="provider-type"
              value={form.type}
              onChange={(event) => onTypeChange(event.target.value)}
            >
              {PROVIDER_DEFINITIONS.map((definition) => (
                <option key={definition.type} value={definition.type}>
                  {definition.displayName}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="provider-model">Model{isModelOptional ? ' (optional)' : ''}</label>
            <input
              id="provider-model"
              type="text"
              list="provider-model-options"
              value={form.model}
              onChange={setField('model')}
              placeholder={isModelOptional ? 'Server default' : def?.defaultModel || 'model id'}
            />
            <datalist id="provider-model-options">
              {(def?.models || []).map((model) => (
                <option key={model} value={model} />
              ))}
            </datalist>
          </div>

          <div className="field">
            <label htmlFor="provider-context-window">Context window (tokens)</label>
            <input
              id="provider-context-window"
              type="number"
              min={PIPELINE_MIN_CONTEXT_WINDOW_TOKENS}
              max={PROVIDER_MAX_CONTEXT_WINDOW_TOKENS}
              step="1"
              value={form.contextWindowTokens}
              onChange={setField('contextWindowTokens')}
              placeholder="Optional; defaults to a safe 60k-char input"
            />
            <div className="note">
              Set this for small-context or local models so pipeline requests are sized to fit.
            </div>
          </div>

          <div className="field">
            <label htmlFor="provider-token">API key / token</label>
            <input
              id="provider-token"
              type="password"
              value={form.token}
              onChange={setField('token')}
              placeholder={
                requiresUrl
                  ? 'optional'
                  : form.type === ProviderType.META_AI
                    ? 'LLM_...'
                    : form.type === ProviderType.GOOGLE_DECISION
                      ? 'AIza...'
                      : 'sk-...'
              }
              aria-describedby="provider-token-note"
              autoComplete="off"
            />
            {editingProvider?.hasToken ? (
              <div id="provider-token-note" className="note">
                {form.type === editingProvider.type
                  ? 'Leave blank to keep the stored token.'
                  : 'Changing the provider type removes the stored token. Enter a new token to replace it.'}
              </div>
            ) : null}
          </div>

          {requiresUrl ? (
            <div className="field full">
              <label htmlFor="provider-url">Base URL</label>
              <input
                id="provider-url"
                type="text"
                value={form.url}
                onChange={setField('url')}
                placeholder={isDecision ? 'http://localhost:8080' : 'http://localhost:8989'}
              />
              {isDecision ? (
                <div className="note">
                  Accepts a server root or /v1 URL. Select it as the topic splitter to place topic
                  boundaries. This API cannot generate pipeline summaries or chat replies.
                </div>
              ) : null}
            </div>
          ) : isDecision ? (
            <div className="field full">
              <div className="note">
                Uses the Gemini Developer API (v1beta) Decisions endpoint. Select it as the topic
                splitter or project chat page scan provider. This API cannot generate pipeline
                summaries or chat replies.
              </div>
            </div>
          ) : null}

          {serviceTiers.length ? (
            <div className="field">
              <label htmlFor="provider-service-tier">Service tier</label>
              <select
                id="provider-service-tier"
                value={form.serviceTier}
                onChange={setField('serviceTier')}
              >
                <option value="">Provider default</option>
                {serviceTiers.map((tier) => (
                  <option key={tier.value} value={tier.value}>
                    {tier.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {reasoningEfforts.length ? (
            <div className="field">
              <label htmlFor="provider-reasoning-effort">Reasoning effort</label>
              <select
                id="provider-reasoning-effort"
                value={form.reasoningEffort}
                onChange={setField('reasoningEffort')}
              >
                <option value="">Provider default</option>
                {reasoningEfforts.map((effort) => (
                  <option key={effort.value} value={effort.value}>
                    {effort.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {!isDecision ? (
            <fieldset className="field-group">
              <legend>Sampling temperature</legend>
              <div className="field-group__fields">
                {TEMPERATURE_TASK_DEFINITIONS.map(({ task, label, hint }) => {
                  const value = form.temperatures?.[task] ?? '';
                  const inputId = `provider-temperature-${task}`;
                  const noteId = `${inputId}-note`;
                  return (
                    <div className="field" key={task}>
                      <label htmlFor={inputId}>{label}</label>
                      <input
                        id={inputId}
                        type="number"
                        min={PROVIDER_MIN_TEMPERATURE}
                        max={PROVIDER_MAX_TEMPERATURE}
                        step="0.1"
                        value={value}
                        onChange={setTemperature(task)}
                        placeholder="Not sent"
                        aria-describedby={noteId}
                      />
                      <div id={noteId} className="note">
                        {hint}{' '}
                        {value === '' ? (
                          <strong>
                            Optional — empty, so no temperature parameter is sent for these requests
                            and the model&apos;s own default applies.
                          </strong>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="note">
                Leave a field empty for models that reject <code>temperature</code>, such as OpenAI
                reasoning models — sending it there fails the request outright.
              </div>
            </fieldset>
          ) : null}

          {error ? <div className="form-error">{error}</div> : null}

          <div className="form-actions">
            <button type="submit" disabled={saving}>
              {isEditing ? 'Save changes' : 'Add provider'}
            </button>
            <button type="button" onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
