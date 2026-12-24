// Extension-page client for the worker's project service (src/extension/background/projects.js).
// Calls reject with an Error when the worker answers `{ok: false}` or transport fails.

import { MSG } from '../runtime/messages.js';
import { browserRuntimeMessenger } from '../../utils/runtimeMessages.js';

/** @typedef {ReturnType<typeof createProjectsApi>} ProjectsApi */

/**
 * @param {{send: function(object): Promise<*>}} messenger
 */
export function createProjectsApi(messenger = browserRuntimeMessenger) {
  async function request(message) {
    const response = await messenger.send(message);
    if (!response?.ok) throw new Error(response?.error || 'Project request failed');
    const { ok: _ok, ...result } = response;
    return result;
  }

  return Object.freeze({
    /** @returns {Promise<{projects: object[], ungroupedGroups: object[]}>} */
    listProjectsOverview: () => request({ type: MSG.listProjectsOverview }),
    /** @param {number} groupId @returns {Promise<{project: object, createdProject: boolean}>} */
    createProjectFromGroup: (groupId) => request({ type: MSG.createProjectFromGroup, groupId }),
    /**
     * @param {number} groupId
     * @returns {Promise<{project: object, createdProject: boolean, tabId: number, createdTab: boolean}>}
     */
    openProjectForGroup: (groupId) => request({ type: MSG.openProjectForGroup, groupId }),
    /**
     * @param {string} projectId
     * @param {number} groupId
     */
    attachProjectToGroup: (projectId, groupId) =>
      request({ type: MSG.attachProjectToGroup, projectId, groupId }),
    /**
     * @param {string} projectId
     * @returns {Promise<{project: object, isOpen: boolean, tabId: number, createdTab: boolean}>}
     */
    openProject: (projectId) => request({ type: MSG.openProject, projectId }),
    /** @param {string} projectId @returns {Promise<{isOpen: boolean, tabId: number|null}>} */
    focusGroup: (projectId) => request({ type: MSG.focusProjectGroup, projectId }),
    /** @param {string} projectId @returns {Promise<{deleted: boolean}>} */
    deleteProject: (projectId) => request({ type: MSG.deleteProject, projectId }),
    /** @param {string} projectId @returns {Promise<{project: object, isOpen: boolean, tabs: object[]}>} */
    getProjectView: (projectId) => request({ type: MSG.getProjectView, projectId }),
    /** @param {string} projectId @param {object} [options] */
    buildProjectTopicTree: (projectId, { fresh = false } = {}) =>
      request({ type: MSG.buildProjectTopicTree, projectId, fresh }),
    /** @param {string} projectId */
    stopProjectTopicTree: (projectId) => request({ type: MSG.stopProjectTopicTree, projectId }),
    /**
     * Saved record or URL page key for a tab's per-page chat.
     * @param {string} projectId
     * @param {number} tabId
     * @returns {Promise<{source: object}>}
     */
    getPageChat: (projectId, tabId) => request({ type: MSG.getProjectPageChat, projectId, tabId }),
    /**
     * Reads a tab's live text as chat sentences.
     * @param {string} projectId
     * @param {number} tabId
     * @returns {Promise<{sentences: string[], truncated: boolean}>}
     */
    capturePageText: (projectId, tabId) =>
      request({ type: MSG.captureProjectPageText, projectId, tabId }),
    /**
     * @param {string} projectId
     * @param {string} excerptId
     * @returns {Promise<{deleted: boolean}>}
     */
    deleteExcerpt: (projectId, excerptId) =>
      request({ type: MSG.deleteProjectExcerpt, projectId, excerptId }),
    /**
     * Acknowledges an excerpt focus request to the background.
     * @param {string} projectId
     * @param {string} excerptId
     * @returns {Promise<{acknowledged: boolean}>}
     */
    acknowledgeExcerptFocus: (projectId, excerptId) =>
      request({ type: MSG.acknowledgeProjectExcerptFocus, projectId, excerptId }),
    /**
     * Reads the full text of the page an excerpt was taken from.
     * @param {string} projectId
     * @param {string} excerptId
     * @returns {Promise<{sentences: string[], truncated: boolean, source: string}>}
     */
    readExcerptPage: (projectId, excerptId) =>
      request({ type: MSG.readProjectExcerptPage, projectId, excerptId }),
    /**
     * Reads a page's full text by URL: the saved record if present, else the live tab.
     * @param {string} projectId
     * @param {string} url
     * @returns {Promise<{sentences: string[], truncated: boolean, source: 'record'|'tab', topics: string[]}>}
     */
    readPageText: (projectId, url) => request({ type: MSG.readProjectPageText, projectId, url }),
    /**
     * Sends a chat request and resolves with the raw response, including `{ok: false}`
     * (the chat turn runner handles those).
     * @param {object} message
     * @returns {Promise<object>}
     */
    sendChatRequest: (message) => messenger.send(message),
  });
}

export const browserProjectsApi = createProjectsApi();
