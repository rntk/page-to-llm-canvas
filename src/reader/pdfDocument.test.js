import { describe, expect, it, vi } from 'vitest';
import { downloadPdf, readPdf } from './pdfDocument.js';

const item = (str) => ({ str, transform: [10, 0, 0, 10, 0, 700], hasEOL: true });

function fakePdfjs(pages, { title, error } = {}) {
  const destroy = vi.fn(async () => {});
  const getDocument = vi.fn(() => ({
    destroy,
    promise: error
      ? Promise.reject(error)
      : Promise.resolve({
          numPages: pages.length,
          getPage: async (number) => ({
            getTextContent: async () => ({ items: pages[number - 1].map(item) }),
            cleanup() {},
          }),
          getMetadata: async () => ({ info: { Title: title } }),
        }),
  }));
  return { getDocument, destroy };
}

describe('downloadPdf', () => {
  it('sends cookies and returns the bytes', async () => {
    const fetchFile = vi.fn(async () => new Response('abc'));
    const data = await downloadPdf('https://a.test/x.pdf', fetchFile);
    expect(data.byteLength).toBe(3);
    expect(fetchFile).toHaveBeenCalledWith('https://a.test/x.pdf', { credentials: 'include' });
  });

  it('explains HTTP and network failures', async () => {
    await expect(
      downloadPdf('https://a.test/x', async () => new Response('', { status: 403 })),
    ).rejects.toThrow('HTTP 403');
    await expect(
      downloadPdf('http://a.test/x', async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).rejects.toThrow('could not download');
  });
});

describe('readPdf', () => {
  it('reports each page in order and returns the title', async () => {
    const pdfjs = fakePdfjs([['One'], [], ['Three']], { title: ' Paper ' });
    const onPage = vi.fn();
    await expect(readPdf(pdfjs, new ArrayBuffer(1), { cMapUrl: 'c/', onPage })).resolves.toEqual({
      title: 'Paper',
    });
    expect(onPage.mock.calls.map(([page]) => page)).toEqual([
      { number: 1, total: 3, paragraphs: ['One'] },
      { number: 2, total: 3, paragraphs: [] },
      { number: 3, total: 3, paragraphs: ['Three'] },
    ]);
    expect(pdfjs.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    [{ name: 'PasswordException' }, 'password-protected'],
    [{ name: 'InvalidPDFException' }, 'not a readable PDF'],
    [new Error('boom'), 'boom'],
  ])('explains open failure %#', async (error, message) => {
    const pdfjs = fakePdfjs([], { error });
    await expect(readPdf(pdfjs, new ArrayBuffer(1), { onPage() {} })).rejects.toThrow(message);
    expect(pdfjs.destroy).toHaveBeenCalledOnce();
  });

  it('rejects a PDF without text', async () => {
    await expect(readPdf(fakePdfjs([[], []]), new ArrayBuffer(1), { onPage() {} })).rejects.toThrow(
      'No text was found',
    );
  });
});
