import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptBlockedStyles } from './blockedStyles.js';

class FakeSheet {
  replaceSync(css) {
    this.css = css;
  }
}

describe('adoptBlockedStyles', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves a working style element alone', () => {
    vi.stubGlobal('CSSStyleSheet', FakeSheet);
    const root = { adoptedStyleSheets: [] };
    adoptBlockedStyles({ sheet: {}, textContent: 'a{}' }, root)();
    expect(root.adoptedStyleSheets).toEqual([]);
  });

  it('adopts blocked rules and removes only its own sheet', () => {
    vi.stubGlobal('CSSStyleSheet', FakeSheet);
    const other = {};
    const root = { adoptedStyleSheets: [other] };
    const remove = adoptBlockedStyles({ sheet: null, textContent: 'a{}' }, root);
    expect(root.adoptedStyleSheets.map((sheet) => sheet.css)).toEqual([undefined, 'a{}']);
    remove();
    expect(root.adoptedStyleSheets).toEqual([other]);
  });
});
