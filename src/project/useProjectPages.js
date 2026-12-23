import { useMemo, useState } from 'react';
import { shareEqual } from '../shared/runtime/shareEqual.js';
import { buildProjectChatPages, createPageNumberLookup } from './projectChatPages.js';

/**
 * The project's one numbered page list. The chat prompts and tools use its `page` numbers and
 * the canvas labels its cards through `pageNumberOf`, so both always name a page the same way.
 *
 * @param {object} input
 * @param {Array<{title?: string, url?: string}>} [input.tabs] The project view's open tabs.
 * @param {{tree?: object|null, eligiblePages?: object[]}|null} [input.merge] The view's topic merge.
 * @returns {{pages: Array<{page: number, title: string, url: string}>,
 *   unreadablePages: Array<{title: string, url: string, reason: string}>,
 *   pageNumberOf: function(string|undefined): (number|null)}}
 */
export function useProjectPages({ tabs, merge }) {
  const eligiblePages = merge?.eligiblePages;
  const savedRecords = merge?.tree?.records;
  const computed = useMemo(
    () =>
      buildProjectChatPages({
        tabs,
        savedPages: [...(eligiblePages || []), ...(savedRecords || [])],
      }),
    [tabs, eligiblePages, savedRecords],
  );
  // Tabs are new objects on every refresh; reuse the page lists while their content is equal
  // so the chat runner stays stable.
  const [stable, setStable] = useState(computed);
  const shared = shareEqual(stable, computed);
  if (shared !== stable) setStable(shared);
  const { pages, unreadablePages } = shared;
  const pageNumberOf = useMemo(() => createPageNumberLookup(pages), [pages]);
  return { pages, unreadablePages, pageNumberOf };
}
