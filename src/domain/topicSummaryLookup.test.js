import { describe, it, expect } from 'vitest';
import { buildSummaryLookup } from './topicSummaryLookup.js';

describe('buildSummaryLookup', () => {
  it('returns an empty map when the index is null', () => {
    const lookup = buildSummaryLookup(null);
    expect(lookup.size).toBe(0);
  });

  it('ignores a non-object index', () => {
    const lookup = buildSummaryLookup('invalid');
    expect(lookup.size).toBe(0);
  });

  it('builds a lookup from topicSummaryIndex', () => {
    const index = { 'Sci>Bio': { runs: [{ text: 'Biology notes' }] } };
    const lookup = buildSummaryLookup(index);
    expect(lookup.get('Sci>Bio')).toBe('Biology notes');
  });

  it('concatenates per-run text from a runs-shaped index entry', () => {
    const index = {
      'Sci>Bio': { runs: [{ text: 'Cells.' }, { text: 'Genes.' }] },
    };
    const lookup = buildSummaryLookup(index);
    expect(lookup.get('Sci>Bio')).toBe('Cells. Genes.');
  });

  it('shows a summary repeated across runs only once', () => {
    const index = {
      'Sci>Bio': { runs: [{ text: 'Cells.' }, { text: 'Cells.' }] },
    };
    const lookup = buildSummaryLookup(index);
    expect(lookup.get('Sci>Bio')).toBe('Cells.');
  });

  it('normalises a display-form index key to the canonical lookup key', () => {
    const index = { 'Tech > AI': { runs: [{ text: 'AI summary' }] } };
    const lookup = buildSummaryLookup(index);
    expect(lookup.get('Tech>AI')).toBe('AI summary');
    expect(lookup.get('Tech > AI')).toBeUndefined();
  });

  it('skips entries with empty summary text', () => {
    const index = { 'Tech>AI': { runs: [] } };
    const lookup = buildSummaryLookup(index);
    expect(lookup.has('Tech>AI')).toBe(false);
  });

  it('skips entries with empty path', () => {
    const index = { '': { runs: [{ text: 'some text' }] } };
    const lookup = buildSummaryLookup(index);
    expect(lookup.has('')).toBe(false);
  });
});
