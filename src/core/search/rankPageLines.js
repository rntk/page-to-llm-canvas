import { tokenize } from './tokenize.js';

/**
 * Ranks page lines by how many distinct query words they contain.
 * @param {string[]} pageSentences
 * @param {string} query
 * @returns {Array<{line: number, score: number}>} Best first; ties keep page order.
 */
export function rankPageLines(pageSentences, query) {
  const wanted = [...new Set(tokenize(query))];
  if (!wanted.length) return [];
  const hits = [];
  pageSentences.forEach((sentence, index) => {
    const words = new Set(tokenize(sentence));
    const score = wanted.reduce((sum, word) => sum + (words.has(word) ? 1 : 0), 0);
    if (score) hits.push({ line: index + 1, score });
  });
  return hits.sort((a, b) => b.score - a.score || a.line - b.line);
}
