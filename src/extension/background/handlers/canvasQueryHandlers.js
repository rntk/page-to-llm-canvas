import { MSG } from '../../../shared/runtime/messages.js';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const isOptionalId = (value) => value === undefined || (typeof value === 'string' && value !== '');

/**
 * Handlers for the canvas query mode, which ranks a record's topics against a
 * user query with typed decision questions. The provider's API key stays in the
 * worker; the canvas receives only answers or an error string.
 *
 * Unlike the project chat's page scan, these are reachable from the
 * web-accessible canvas modal, like the article chat's completions.
 *
 * @param {object} deps
 * @param {{getConfig: Function, decide: Function, cancelTurn: Function}} deps.decisionService
 */
export function createCanvasQueryHandlers({ decisionService }) {
  return {
    [MSG.getCanvasQueryConfig]: {
      requiresExtensionPage: false,
      validate: () => null,
      async handle() {
        return decisionService.getConfig();
      },
    },

    [MSG.canvasQueryDecide]: {
      requiresExtensionPage: false,
      validate(msg) {
        if (!isPlainObject(msg.questions)) return 'questions must be an object';
        if (Object.keys(msg.questions).length === 0) return 'questions must not be empty';
        return isOptionalId(msg.queryId) ? null : 'invalid queryId';
      },
      async handle(msg) {
        return decisionService.decide({
          state: msg.state,
          questions: msg.questions,
          chatTurnId: msg.queryId,
        });
      },
    },

    [MSG.cancelCanvasQuery]: {
      requiresExtensionPage: false,
      validate(msg) {
        return typeof msg.queryId === 'string' && msg.queryId ? null : 'missing queryId';
      },
      async handle(msg) {
        decisionService.cancelTurn(msg.queryId);
        return { ok: true };
      },
    },
  };
}
