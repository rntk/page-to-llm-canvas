import { sendRuntimeMessage } from '../../utils/runtimeMessages.js';
import { MSG } from './messages.js';

const NO_LLM_PROVIDER_MESSAGE =
  'No LLM provider configured. Add one in Options before picking blocks so PageToLLM can process the selected data.';

const NO_ACTIVE_LLM_PROVIDER_MESSAGE =
  'No active LLM provider selected. Choose an active provider in Options before picking blocks.';

export function providerConfigurationMessage(state) {
  const providers = Array.isArray(state && state.providers) ? state.providers : [];
  if (providers.length === 0) return NO_LLM_PROVIDER_MESSAGE;
  if (!state || !state.activeId) return NO_ACTIVE_LLM_PROVIDER_MESSAGE;
  return '';
}

export function providerReadinessState(response, error) {
  if (error) {
    return {
      ready: false,
      disabled: true,
      error: `${error.message || 'Unable to load LLM provider settings'}. Open Options and check your LLM provider configuration.`,
    };
  }
  if (!response || !response.ok) {
    return {
      ready: false,
      disabled: true,
      error: `${response?.error || 'Unable to load LLM provider settings'}. Open Options and check your LLM provider configuration.`,
    };
  }
  const message = providerConfigurationMessage(response);
  return { ready: !message, disabled: Boolean(message), error: message };
}

export async function loadProviderReadinessState() {
  try {
    return providerReadinessState(await sendRuntimeMessage({ type: MSG.listProviders }));
  } catch (err) {
    return providerReadinessState(null, err);
  }
}
