import { startContentHost } from '../content/contentHost.js';
import { startReader } from './readerApp.js';

// The reader is an extension page, so its files resolve against its own origin.
// `runtime.getURL` may return dynamic URLs, which the page's CSP does not cover.
const assetUrl = (path) => new URL(path, document.baseURI).href;

// pdf.js ships as separate files: it starts its own module worker by URL.
async function loadPdfjs() {
  const pdfjs = await import(/* @vite-ignore */ assetUrl('pdfjs/pdf.min.mjs'));
  pdfjs.GlobalWorkerOptions.workerSrc = assetUrl('pdfjs/pdf.worker.min.mjs');
  return pdfjs;
}

void startReader({
  document,
  search: window.location.search,
  loadPdfjs,
  cMapUrl: assetUrl('pdfjs/cmaps/'),
  startHost: (options) => startContentHost({ ...options, getURL: assetUrl }),
});
