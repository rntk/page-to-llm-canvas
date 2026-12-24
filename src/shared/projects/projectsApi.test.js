import { describe, it, expect, vi } from 'vitest';
import { MSG } from '../runtime/messages.js';
import { createProjectsApi } from './projectsApi.js';

describe('projects api', () => {
  it('sends typed messages and strips ok from results', async () => {
    const send = vi.fn(async () => ({ ok: true, project: { id: 'a' }, isOpen: true, tabs: [] }));
    const api = createProjectsApi({ send });
    expect(await api.getProjectView('a')).toEqual({ project: { id: 'a' }, isOpen: true, tabs: [] });
    expect(send).toHaveBeenCalledWith({ type: MSG.getProjectView, projectId: 'a' });
    await api.openProjectForGroup(4);
    expect(send).toHaveBeenLastCalledWith({ type: MSG.openProjectForGroup, groupId: 4 });
    await api.attachProjectToGroup('a', 4);
    expect(send).toHaveBeenLastCalledWith({
      type: MSG.attachProjectToGroup,
      projectId: 'a',
      groupId: 4,
    });
    await api.focusGroup('b');
    expect(send).toHaveBeenLastCalledWith({ type: MSG.focusProjectGroup, projectId: 'b' });
    await api.buildProjectTopicTree('a', { fresh: true });
    expect(send).toHaveBeenLastCalledWith({
      type: MSG.buildProjectTopicTree,
      projectId: 'a',
      fresh: true,
    });
    await api.stopProjectTopicTree('a');
    expect(send).toHaveBeenLastCalledWith({ type: MSG.stopProjectTopicTree, projectId: 'a' });
  });

  it('reads page text for the project chat and passes chat requests through raw', async () => {
    const send = vi.fn(async (message) =>
      message.type === MSG.readProjectPageText
        ? { ok: true, sentences: ['One.'], truncated: false, source: 'record', topics: ['T'] }
        : { ok: false, error: 'nope', cancelled: true },
    );
    const api = createProjectsApi({ send });
    expect(await api.readPageText('a', 'https://x.test/')).toEqual({
      sentences: ['One.'],
      truncated: false,
      source: 'record',
      topics: ['T'],
    });
    expect(send).toHaveBeenCalledWith({
      type: MSG.readProjectPageText,
      projectId: 'a',
      url: 'https://x.test/',
    });
    // Chat requests keep their {ok: false} shape; the turn runner interprets it.
    const request = { type: MSG.projectChatDecide, questions: { q: {} }, chatTurnId: 't' };
    expect(await api.sendChatRequest(request)).toEqual({
      ok: false,
      error: 'nope',
      cancelled: true,
    });
    expect(send).toHaveBeenLastCalledWith(request);
  });

  it('rejects worker errors and empty responses', async () => {
    await expect(
      createProjectsApi({
        send: async () => ({ ok: false, error: 'nope' }),
      }).listProjectsOverview(),
    ).rejects.toThrow('nope');
    await expect(
      createProjectsApi({ send: async () => undefined }).deleteProject('a'),
    ).rejects.toThrow('Project request failed');
  });
});
