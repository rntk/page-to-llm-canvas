# PDF reader

Browsers show PDFs in their own viewer, which extensions cannot read or draw on. For a PDF tab the popup therefore replaces **Pick Blocks** with **Open PDF in Reader**, which opens the extension's `reader.html` next to it. The reader downloads the PDF with the user's cookies, extracts its text with the bundled [pdf.js](https://github.com/mozilla/pdf.js), and shows it as plain paragraphs, one section per page. The popup recognizes a PDF by the tab's content type, or by a `.pdf` address when the content script cannot answer.

You can read a PDF without an LLM provider. When you click **Pick Blocks**, the reader checks the current provider settings. If you need to add or select a provider, it directs you to **Options**.

The reader page runs the same page-side host as web pages ([`contentHost.js`](../src/content/contentHost.js)), so the picker, rails, canvas, hierarchy, tree and chat work unchanged. Records are saved under the PDF's original URL, not the reader's, so the popup lists them on both the PDF tab and the reader tab. The reader tab is disposable: opening a saved view from the PDF tab opens a new reader. Canvas, hierarchy and tree open at once from the record; rails wait until the text is extracted again, and find their blocks through the per-page section ids.

If you try to jump from a saved canvas to a passage before the text is available, the canvas stays open and the reader explains why. Try the jump again once the PDF has loaded.

When the download fails, the reader offers to open a downloaded copy of the same PDF. This is the way to read local files and PDFs on plain-HTTP sites, which the extension's connection policy does not allow it to fetch.

Text extraction is deliberately simple ([`pdfText.js`](../src/reader/pdfText.js)): lines are joined into paragraphs by spacing and font size. Tables, formulas and running headers come through as raw text, and images are not shown. Scanned PDFs have no text and are rejected with a message; there is no OCR. The [project canvas](16-project-canvas.md) does not read reader tabs yet.

Entrypoint: [`src/reader/main.js`](../src/reader/main.js) (page logic: [`readerApp.js`](../src/reader/readerApp.js))
