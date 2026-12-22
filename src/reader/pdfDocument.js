import { textItemsToParagraphs } from './pdfText.js';

/** A failure whose message is written for the reader's user. */
export class PdfReadError extends Error {}

/**
 * Download a PDF with the user's cookies for its site.
 *
 * @param {string} url
 * @param {function(string, object): Promise<Response>} [fetchFile]
 * @returns {Promise<ArrayBuffer>}
 */
export async function downloadPdf(url, fetchFile = (...args) => fetch(...args)) {
  let response;
  try {
    response = await fetchFile(url, { credentials: 'include' });
  } catch {
    // Offline, or a source the extension's connection policy does not allow
    // (local files and plain-HTTP sites).
    throw new PdfReadError('The extension could not download this PDF.');
  }
  if (!response.ok) {
    throw new PdfReadError(`The site refused to send this PDF (HTTP ${response.status}).`);
  }
  return response.arrayBuffer();
}

function describeOpenError(err) {
  if (err?.name === 'PasswordException') return 'This PDF is password-protected.';
  if (err?.name === 'InvalidPDFException') {
    return 'The downloaded file is not a readable PDF. The site may require you to sign in.';
  }
  return `This PDF could not be read: ${err?.message || String(err)}`;
}

/**
 * Extract a PDF's text page by page.
 *
 * @param {object} pdfjs The pdf.js module.
 * @param {ArrayBuffer} data
 * @param {object} options
 * @param {string} options.cMapUrl Base URL of the bundled character maps.
 * @param {function({number: number, total: number, paragraphs: string[]}): void} options.onPage
 * @returns {Promise<{title: string}>}
 */
export async function readPdf(pdfjs, data, { cMapUrl, onPage }) {
  const task = pdfjs.getDocument({ data, cMapUrl, cMapPacked: true, disableFontFace: true });
  try {
    const pdf = await task.promise;
    let hasText = false;
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      const paragraphs = textItemsToParagraphs(items);
      hasText ||= paragraphs.length > 0;
      onPage({ number, total: pdf.numPages, paragraphs });
      page.cleanup();
    }
    if (!hasText) {
      throw new PdfReadError(
        'No text was found in this PDF. It is probably a scan, which is not supported.',
      );
    }
    const metadata = await pdf.getMetadata().catch(() => null);
    const title = metadata?.info?.Title;
    return { title: typeof title === 'string' ? title.trim() : '' };
  } catch (err) {
    throw err instanceof PdfReadError ? err : new PdfReadError(describeOpenError(err));
  } finally {
    await task.destroy();
  }
}
