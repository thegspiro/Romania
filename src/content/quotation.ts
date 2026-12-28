/**
 * A passage from a source, as it goes into the text with its citation.
 *
 * No imports: the writing screen bundles this file for the browser.
 */

/** Chicago sets a quotation of a hundred words or more as a block. */
export const BLOCK_WORDS = 100;

export interface Quotation {
  markdown: string;
  /** A block stands between paragraphs; anything else runs on in one. */
  block: boolean;
}

/**
 * The words exactly as the source has them.
 *
 * Two things are changed, both of which Chicago asks for and no reader takes
 * for a misquotation: quotation marks inside a run-in quotation become single
 * ones, and characters Markdown would read as formatting are escaped.
 */
export function quotation(passage: string, slug: string, pages: string): Quotation {
  const paragraphs = passage
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((paragraph) => escapeMarkdown(paragraph.replace(/\s+/g, ' ').trim()))
    .filter((paragraph) => paragraph !== '');
  const cleaned = pages.replace(/[[\]\n|]/g, '').trim();
  const citation = `[[cite:${slug}${cleaned === '' ? '' : `|${cleaned}`}]]`;

  const words = paragraphs.join(' ').split(' ').length;
  if (paragraphs.length > 1 || words >= BLOCK_WORDS) {
    return {
      markdown: `${paragraphs.map((paragraph) => `> ${paragraph}`).join('\n>\n')}${citation}`,
      block: true,
    };
  }
  return { markdown: `“${singleQuotes(paragraphs[0] ?? '')}”${citation}`, block: false };
}

function escapeMarkdown(text: string): string {
  return (
    text
      .replace(/[\\`*_[\]^~<>|$]/g, '\\$&')
      // At the start of a paragraph these begin a heading or a list.
      .replace(/^([#+-])/, '\\$1')
      .replace(/^(\d+)([.)])(?=\s)/, '$1\\$2')
  );
}

function singleQuotes(text: string): string {
  return text
    .replace(/[“„]/g, '‘')
    .replace(/”/g, '’')
    .replace(/(^|[\s(—–])"/g, '$1‘')
    .replace(/"/g, '’');
}

/** Two whole numbers of one kind, Arabic or Roman. */
const FACING = /^(?=\d+\s*[-–]\s*\d+$|[ivxlcdm]+\s*[-–]\s*[ivxlcdm]+$)(\w+)\s*[-–]\s*(\w+)$/i;

/** "45", or "45-46" for a passage that runs over the page. */
export function pageRange(first: string, last: string): string {
  if (first === '' || last === '') return '';
  if (first === last) return first;
  // A scan of two facing pages is one page here, labelled "198–199".
  // "A-12" is one number with a dash in it.
  const from = FACING.exec(first)?.[1] ?? first;
  const to = FACING.exec(last)?.[2] ?? last;
  // Another plain dash would leave nobody able to say where the range is.
  return `${from}${/[-–]/.test(from + to) ? ' to ' : '-'}${to}`;
}
