import { describe, expect, it, vi } from 'vitest';
import { MSG } from '../../../shared/runtime/messages.js';
import { createCanvasQueryHandlers } from './canvasQueryHandlers.js';

const setup = () => {
  const decisionService = {
    getConfig: vi.fn(async () => ({ ok: true, mode: 'decision' })),
    decide: vi.fn(async () => ({ ok: true, answers: {} })),
    cancelTurn: vi.fn(),
  };
  return { decisionService, handlers: createCanvasQueryHandlers({ decisionService }) };
};

describe('canvas query handlers', () => {
  it('are reachable from the web-accessible canvas modal', () => {
    const { handlers } = setup();
    for (const entry of Object.values(handlers)) expect(entry.requiresExtensionPage).toBe(false);
  });

  it('validates decide requests', () => {
    const { validate } = setup().handlers[MSG.canvasQueryDecide];
    expect(validate({ questions: [] })).toBe('questions must be an object');
    expect(validate({ questions: {} })).toBe('questions must not be empty');
    expect(validate({ questions: { a: {} }, queryId: '' })).toBe('invalid queryId');
    expect(validate({ questions: { a: {} }, queryId: 'q1' })).toBeNull();
  });

  it('forwards decisions with the query id as the cancellation turn', async () => {
    const { handlers, decisionService } = setup();
    const msg = { state: { user_query: 'x' }, questions: { p1: {} }, queryId: 'q1' };
    await handlers[MSG.canvasQueryDecide].handle(msg);
    expect(decisionService.decide).toHaveBeenCalledWith({
      state: msg.state,
      questions: msg.questions,
      chatTurnId: 'q1',
    });
  });

  it('cancels a query and returns the config', async () => {
    const { handlers, decisionService } = setup();
    expect(handlers[MSG.cancelCanvasQuery].validate({})).toBe('missing queryId');
    await handlers[MSG.cancelCanvasQuery].handle({ queryId: 'q1' });
    expect(decisionService.cancelTurn).toHaveBeenCalledWith('q1');
    await expect(handlers[MSG.getCanvasQueryConfig].handle({})).resolves.toEqual({
      ok: true,
      mode: 'decision',
    });
  });
});
