import { describe, expect, it } from 'vitest';
import {
  buildReaderUrl,
  normalizePdfSource,
  parseReaderRoute,
  resolveReaderSource,
} from './readerPage.js';

const BASE = 'chrome-extension://abc/reader.html';
const SRC = 'https://a.test/x.pdf?token=a&b=c d';

describe('reader page URLs', () => {
  it('round-trips the source and view', () => {
    const url = buildReaderUrl(BASE, { src: SRC, key: 'k', mode: 'chat' });
    expect(parseReaderRoute(new URL(url).search)).toEqual({
      src: new URL(SRC).href,
      key: 'k',
      mode: 'chat',
    });
  });

  it('drops fragments, unsafe schemes and unknown modes', () => {
    expect(normalizePdfSource('https://a.test/x.pdf#page=2')).toBe('https://a.test/x.pdf');
    expect(normalizePdfSource('javascript:alert(1)')).toBe('');
    expect(normalizePdfSource(undefined)).toBe('');
    expect(parseReaderRoute('?src=data:text/html,x&key=k&mode=evil')).toEqual({
      src: '',
      key: 'k',
      mode: 'canvas',
    });
  });

  it('resolves only reader tabs to their PDF', () => {
    expect(resolveReaderSource(buildReaderUrl(BASE, { src: 'file:///a.pdf' }), BASE)).toBe(
      'file:///a.pdf',
    );
    expect(resolveReaderSource('https://b.test/?src=https://a.test/x', BASE)).toBe(
      'https://b.test/?src=https://a.test/x',
    );
    expect(resolveReaderSource(BASE, BASE)).toBe(BASE);
    expect(resolveReaderSource(undefined, BASE)).toBe('');
  });
});
