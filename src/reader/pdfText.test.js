import { describe, expect, it } from 'vitest';
import { textItemsToParagraphs } from './pdfText.js';

const line = (str, y, size = 10) => ({ str, transform: [size, 0, 0, size, 50, y], hasEOL: true });

describe('textItemsToParagraphs', () => {
  it('joins wrapped lines and splits on a larger gap', () => {
    expect(
      textItemsToParagraphs([
        line('First line', 700),
        line('continues here.', 688),
        line('Second paragraph', 660),
        line('goes on.', 648),
      ]),
    ).toEqual(['First line continues here.', 'Second paragraph goes on.']);
  });

  it('rejoins words hyphenated across lines but keeps other hyphens', () => {
    expect(
      textItemsToParagraphs([
        line('an exam-', 700),
        line('ple of Anglo-', 688),
        line('Saxon text', 676),
      ]),
    ).toEqual(['an example of Anglo- Saxon text']);
  });

  it('separates a heading by font size', () => {
    expect(
      textItemsToParagraphs([line('Title', 700, 20), line('Body text', 688), line('more', 676)]),
    ).toEqual(['Title', 'Body text more']);
  });

  it('continues a sentence into the next column', () => {
    expect(
      textItemsToParagraphs([
        line('left one', 112),
        line('left two', 100),
        line('right one.', 700),
        line('right two', 688),
      ]),
    ).toEqual(['left one left two right one. right two']);
  });

  it('starts a paragraph in the next column after a finished sentence', () => {
    expect(
      textItemsToParagraphs([line('left one', 112), line('left two.', 100), line('Right', 700)]),
    ).toEqual(['left one left two.', 'Right']);
  });

  it('concatenates fragments of one line and skips empty and marked-content items', () => {
    expect(
      textItemsToParagraphs([
        { type: 'beginMarkedContent' },
        { str: 'Hello', transform: [10, 0, 0, 10, 0, 700], hasEOL: false },
        { str: '  ', transform: [10, 0, 0, 10, 0, 700], hasEOL: false },
        { str: 'world', transform: [10, 0, 0, 10, 0, 700], hasEOL: false },
        { str: '', transform: [10, 0, 0, 10, 0, 700], hasEOL: true },
        { str: ' ', transform: [10, 0, 0, 10, 0, 600], hasEOL: true },
      ]),
    ).toEqual(['Hello world']);
    expect(textItemsToParagraphs(undefined)).toEqual([]);
  });
});
