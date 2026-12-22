// Turns pdf.js text items (positioned fragments) into plain paragraphs. Only a
// rough reading order is recovered: tables, formulas and running headers stay
// as whatever text the PDF stores.

const PARAGRAPH_GAP_RATIO = 1.35;
const FONT_SIZE_CHANGE_RATIO = 1.15;
const SENTENCE_END = /[.!?…:。！？]["'”’)\]]*$/u;
const HYPHENATED_END = /\p{L}[-\u00AD\u2010]$/u;

function toLines(items) {
  const lines = [];
  let line = null;
  const flush = () => {
    if (line) {
      const text = line.text.replace(/\s+/g, ' ').trim();
      if (text) lines.push({ ...line, text });
    }
    line = null;
  };
  for (const item of items) {
    if (typeof item?.str !== 'string') continue;
    if (item.str) {
      const [, , c = 0, d = 0, , y = 0] = item.transform || [];
      line ??= { text: '', y, size: 0 };
      line.text += item.str;
      if (item.str.trim()) line.size = Math.max(line.size, Math.hypot(c, d));
    }
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

function typicalLineGap(lines) {
  const gaps = [];
  for (let i = 1; i < lines.length; i += 1) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > lines[i].size * 0.5 && gap < lines[i].size * 4) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)] : Infinity;
}

function startsParagraph(previous, line, lineGap) {
  const gap = previous.y - line.y;
  // Moving up the page means a new column; the sentence may continue there.
  if (gap < -line.size) return SENTENCE_END.test(previous.text);
  if (gap > lineGap * PARAGRAPH_GAP_RATIO) return true;
  const small = Math.min(previous.size, line.size);
  const large = Math.max(previous.size, line.size);
  // Same-row fragments (superscripts, table cells) stay together.
  return gap > small * 0.5 && large > small * FONT_SIZE_CHANGE_RATIO;
}

function joinLine(text, next) {
  if (HYPHENATED_END.test(text) && /^\p{Ll}/u.test(next)) return text.slice(0, -1) + next;
  return `${text} ${next}`;
}

/**
 * @param {Array<{str?: string, transform?: number[], hasEOL?: boolean}>} items
 *   `items` of a pdf.js `getTextContent()` result.
 * @returns {string[]} Paragraphs in the PDF's own text order.
 */
export function textItemsToParagraphs(items) {
  const lines = toLines(items || []);
  const lineGap = typicalLineGap(lines);
  const paragraphs = [];
  lines.forEach((line, index) => {
    if (index === 0 || startsParagraph(lines[index - 1], line, lineGap)) {
      paragraphs.push(line.text);
    } else {
      paragraphs.push(joinLine(paragraphs.pop(), line.text));
    }
  });
  return paragraphs;
}
