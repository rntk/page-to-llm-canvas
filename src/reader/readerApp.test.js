// @vitest-environment happy-dom
import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findTextBlocks } from '../content/selection/findTextBlocks.js';
import { startReader } from './readerApp.js';
import { PdfReadError } from './pdfDocument.js';
import { buildReaderUrl } from '../shared/runtime/readerPage.js';
import { sendRuntimeMessage } from '../utils/runtimeMessages.js';

vi.mock('../utils/runtimeMessages.js', () => ({ sendRuntimeMessage: vi.fn() }));

const SRC = 'https://a.test/docs/My%20paper.pdf';
const search = (target) => new URL(buildReaderUrl('https://ext.test/reader.html', target)).search;

const pdfWithPages = (pages) => ({
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: async (number) => ({
        getTextContent: async () => ({
          items: [{ str: pages[number - 1], transform: [1, 0, 0, 10, 0, 1], hasEOL: true }],
        }),
        cleanup() {},
      }),
      getMetadata: async () => ({ info: {} }),
    }),
  }),
});
const pdfjs = pdfWithPages(['<b>Page 1</b>', '<b>Page 2</b>']);

let host;
let hostOptions;

function start(target, overrides = {}) {
  return startReader({
    document,
    search: target ? search(target) : '',
    loadPdfjs: async () => pdfjs,
    cMapUrl: 'cmaps/',
    startHost: (options) => {
      hostOptions = options;
      return host;
    },
    download: async () => new ArrayBuffer(1),
    ...overrides,
  });
}

const byId = (id) => document.getElementById(id);

beforeEach(() => {
  sendRuntimeMessage.mockResolvedValue({ ok: true, providers: [{ id: 'p' }], activeId: 'p' });
  const html = fs.readFileSync('src/extension/pages/reader.html', 'utf8');
  document.body.innerHTML = html
    .match(/<body>([\s\S]*)<\/body>/)[1]
    .replace(/<script[\s\S]*?<\/script>/g, '');
  host = { openSelection: vi.fn(async () => {}), openRecordView: vi.fn(async () => {}) };
  hostOptions = null;
});

describe('startReader', () => {
  it('renders page text literally and submits picks under the PDF address', async () => {
    await start({ src: SRC });
    expect(document.querySelector('#pdf-page-2 > p').textContent).toBe('<b>Page 2</b>');
    expect(byId('reader-title').textContent).toBe('My paper.pdf');
    expect(hostOptions.getPageUrl()).toBe(SRC);
    expect(hostOptions.getUnavailableReason()).toBe('');
    byId('reader-pick').click();
    await vi.waitFor(() => expect(host.openSelection).toHaveBeenCalledOnce());
    expect(host.openRecordView).not.toHaveBeenCalled();
  });

  it.each([
    [2, [30, 1000]],
    [3, [500, 500, 100]],
    [4, [300, 300, 300, 300]],
    [5, [100, 400, 400, 400, 100]],
  ])('Find selects all text in a %i-page PDF', async (_pageCount, pageLengths) => {
    const pages = pageLengths.map((length, index) => String(index + 1).repeat(length));
    await start({ src: SRC }, { loadPdfjs: async () => pdfWithPages(pages) });

    const result = await findTextBlocks(document);
    expect(result.status).toBe('found');
    expect(result.blocks.map(({ element }) => element)).toEqual([byId('reader-content')]);
    expect(result.blocks[0].mass).toBe(pages.join('').length);
    expect(pages.map((_, index) => byId(`pdf-page-${index + 1}`).textContent)).toEqual(pages);
  });

  it('Find adds unselected PDF pages around a manual pick', async () => {
    const pages = ['Cover', 'Main text '.repeat(100), 'References'];
    await start({ src: SRC }, { loadPdfjs: async () => pdfWithPages(pages) });

    const result = await findTextBlocks(document, { selected: [byId('pdf-page-3')] });
    expect(result.status).toBe('found');
    expect(result.blocks.map(({ element }) => element.id)).toEqual(['pdf-page-1', 'pdf-page-2']);
  });

  it('opens rails only after the text is there, and record frames right away', async () => {
    let finish;
    const download = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const rail = start({ src: SRC, key: 'k', mode: 'topics' }, { download });
    expect(host.openRecordView).not.toHaveBeenCalled();
    expect(hostOptions.getUnavailableReason()).toContain('still loading');
    finish(new ArrayBuffer(1));
    await rail;
    expect(host.openRecordView).toHaveBeenCalledWith('k', 'topics');

    host.openRecordView.mockClear();
    const canvas = start({ src: SRC, key: 'k', mode: 'canvas' }, { download });
    expect(host.openRecordView).toHaveBeenCalledWith('k', 'canvas');
    finish(new ArrayBuffer(1));
    await canvas;
    expect(host.openRecordView).toHaveBeenCalledOnce();
  });

  it('offers a local copy when the download fails', async () => {
    await start(
      { src: SRC, key: 'k', mode: 'topics' },
      {
        download: async () => {
          throw new PdfReadError('nope');
        },
      },
    );
    expect(byId('reader-status').textContent).toBe('nope');
    expect(byId('reader-fallback').hidden).toBe(false);
    expect(byId('reader-pick').disabled).toBe(true);
    expect(hostOptions.getUnavailableReason()).not.toBe('');

    const input = byId('reader-file');
    Object.defineProperty(input, 'files', {
      value: [{ arrayBuffer: async () => new ArrayBuffer(1) }],
    });
    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(host.openRecordView).toHaveBeenCalledWith('k', 'topics'));
    expect(byId('reader-fallback').hidden).toBe(true);
    expect(byId('reader-pick').disabled).toBe(false);
  });

  it('keeps PDF reading available and explains provider setup when picking is unavailable', async () => {
    sendRuntimeMessage.mockResolvedValueOnce({ ok: true, providers: [] });
    await start({ src: SRC });
    byId('reader-pick').click();
    await vi.waitFor(() =>
      expect(byId('reader-status').textContent).toContain('Add one in Options'),
    );
    expect(host.openSelection).not.toHaveBeenCalled();
    expect(document.querySelector('#pdf-page-1')).not.toBeNull();

    byId('reader-pick').click();
    await vi.waitFor(() => expect(host.openSelection).toHaveBeenCalledOnce());
    expect(byId('reader-status').textContent).toBe('');
  });

  it('does nothing without a valid PDF address', async () => {
    await start(null);
    expect(hostOptions).toBeNull();
    expect(byId('reader-status').textContent).toContain('No PDF address');
  });
});
