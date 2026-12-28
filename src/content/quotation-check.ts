/**
 * Whether a quotation says what its source says.
 *
 * It compares letters and digits and nothing else. Punctuation, spacing,
 * capitals and accents change for good reasons between a page and a quotation
 * of it: Chicago turns inner quotation marks single, a line break leaves a
 * hyphen behind, and "[T]he" begins a sentence. What is left is the words, and
 * a wrong word is the mistake worth finding.
 */
import { plainWords } from './marks.js';
import { parseReferences, type ParsedReference } from './references.js';

export interface Quotation {
  /** As it stands in the text, without formatting. */
  passage: string;
  /** The citations it is followed by. Any one of them may be where it is from. */
  citations: { slug: string; locator: string | undefined }[];
}

/** Below this a quotation is as likely to be a turn of phrase as a passage. */
const SHORTEST = 3;

const QUOTED = /“([^”]+)”|„([^”“]+)[”“]|"([^"]+)"/g;

/** Paragraphs, with each run of ">" lines as one of its own. */
function blocks(markdown: string): { text: string; isQuote: boolean }[] {
  const found: { text: string; isQuote: boolean }[] = [];
  let lines: string[] = [];
  let quoting = false;
  const close = (): void => {
    if (lines.length > 0) found.push({ text: lines.join('\n'), isQuote: quoting });
    lines = [];
  };
  for (const line of markdown.split(/\r?\n/)) {
    const isQuote = /^ {0,3}>/.test(line);
    if (isQuote !== quoting || (!isQuote && line.trim() === '')) close();
    quoting = isQuote;
    if (isQuote) lines.push(line.replace(/^ {0,3}> ?/, ''));
    else if (line.trim() !== '') lines.push(line);
  }
  close();
  return found;
}

/** Citations with nothing but space between them belong together. */
function citationGroups(text: string): { start: number; end: number; cited: ParsedReference[] }[] {
  const groups: { start: number; end: number; cited: ParsedReference[] }[] = [];
  for (const reference of parseReferences(text)) {
    if (reference.kind !== 'cite') continue;
    const end = reference.index + reference.raw.length;
    const last = groups.at(-1);
    if (last !== undefined && text.slice(last.end, reference.index).trim() === '') {
      last.cited.push(reference);
      last.end = end;
    } else {
      groups.push({ start: reference.index, end, cited: [reference] });
    }
  }
  return groups;
}

/** Every quotation that a citation follows in the same paragraph. */
export function findQuotations(markdown: string): Quotation[] {
  const found: Quotation[] = [];
  const add = (passage: string, cited: readonly ParsedReference[]): void => {
    const words = plainWords(passage.replace(/\\(?=[^\p{L}\p{N}\s])/gu, ''));
    if (words.split(' ').length < SHORTEST) return;
    found.push({
      passage: words,
      citations: cited.map(({ slug, argument }) => ({ slug, locator: argument })),
    });
  };

  for (const block of blocks(markdown)) {
    const groups = citationGroups(block.text);
    if (block.isQuote) {
      let from = 0;
      for (const group of groups) {
        add(block.text.slice(from, group.start), group.cited);
        from = group.end;
      }
      continue;
    }
    for (const match of block.text.matchAll(QUOTED)) {
      const group = groups.find(({ start }) => start >= match.index + match[0].length);
      if (group !== undefined) add(match[1] ?? match[2] ?? match[3] ?? '', group.cited);
    }
  }
  return found;
}

function lettersOf(text: string): string {
  return text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** What was left out or put in by the author is where a passage is cut. */
function fragmentsOf(passage: string): string[] {
  return passage
    .split(/\[[^\]]*\]|…|\.(?:\s?\.){2,3}/)
    .map(lettersOf)
    .filter((fragment) => fragment !== '');
}

export interface SourcePages {
  letters: string;
  /** Where each page starts in `letters`. */
  pages: { label: string; start: number }[];
}

export function preparePages(pages: readonly { label: string; body: string }[]): SourcePages {
  let letters = '';
  const starts = pages.map(({ label, body }) => {
    const start = letters.length;
    letters += lettersOf(body);
    return { label, start };
  });
  return { letters, pages: starts };
}

/**
 * The page labels a locator names, or null when it is not a list of pages.
 * "123-25" is 123 to 125, as Chicago shortens it, and "45n3" is on page 45.
 */
export function pagesNamed(locator: string): Set<string> | null {
  const labels = new Set<string>();
  for (const part of locator.replace(/^\s*pp?\.?\s*(?=[\divxlc])/i, '').split(',')) {
    const match = /^\s*(\d{1,6}|[ivxlc]+)(?:n+\d*)?(?:\s*[-–—]\s*(\d{1,6}|[ivxlc]+))?\s*$/i.exec(
      part,
    );
    if (match === null) return null;
    const [, first, last] = match;
    labels.add(first!.toLowerCase());
    if (last === undefined) continue;
    if (!/^\d+$/.test(first!) || !/^\d+$/.test(last)) {
      labels.add(last.toLowerCase());
      continue;
    }
    const from = Number(first);
    const to = Number(last.length < first!.length ? first!.slice(0, -last.length) + last : last);
    for (let page = from; page <= to && page - from <= 500; page += 1) labels.add(String(page));
  }
  return labels;
}

/**
 * A page with no printed number cannot be told from the one cited. Facing pages
 * scanned together are one page labelled "198–199", and either number is right.
 */
function isNamed(label: string, wanted: ReadonlySet<string>): boolean {
  return label === '' || [...(pagesNamed(label) ?? [label])].some((page) => wanted.has(page));
}

export type QuotationVerdict =
  | { result: 'matches' }
  /** The words are there, on another page than the one cited. */
  | { result: 'elsewhere'; pages: string }
  /** `until` is as far as the words agree, when that is far enough to say. */
  | { result: 'differs'; until: string | null; page: string };

/** Where the fragments stand, in order, for every place the first one does. */
function* places(fragments: readonly string[], letters: string): Generator<[number, number]> {
  let start = letters.indexOf(fragments[0]!);
  while (start !== -1) {
    let end = start + fragments[0]!.length;
    let isWhole = true;
    for (const fragment of fragments.slice(1)) {
      const at = letters.indexOf(fragment, end);
      if (at === -1) {
        isWhole = false;
        break;
      }
      end = at + fragment.length;
    }
    if (!isWhole) return;
    yield [start, end];
    start = letters.indexOf(fragments[0]!, start + 1);
  }
}

function labelsBetween(source: SourcePages, start: number, end: number): string[] {
  return source.pages
    .filter(
      (page, index) => page.start < end && (source.pages[index + 1]?.start ?? Infinity) > start,
    )
    .map((page) => page.label);
}

export function checkQuotation(
  passage: string,
  locator: string | undefined,
  source: SourcePages,
): QuotationVerdict {
  const fragments = fragmentsOf(passage);
  if (fragments.length === 0) return { result: 'matches' };
  const wanted = locator === undefined ? null : pagesNamed(locator);

  let first: string[] | null = null;
  for (const [start, end] of places(fragments, source.letters)) {
    const labels = labelsBetween(source, start, end);
    if (wanted === null || labels.every((label) => isNamed(label, wanted))) {
      return { result: 'matches' };
    }
    first ??= labels;
  }
  if (first !== null) {
    const shown = first.filter((label) => label !== '');
    return {
      result: 'elsewhere',
      pages: shown.length > 1 ? `${shown[0]!}–${shown.at(-1)!}` : shown[0]!,
    };
  }

  return { result: 'differs', ...agreement(passage, source) };
}

/** The most of the passage's opening that the source has, word by word. */
function agreement(passage: string, source: SourcePages): { until: string | null; page: string } {
  const words = passage.split(' ');
  let low = 0;
  let high = words.length;
  const placeOf = (count: number): number => {
    const fragments = fragmentsOf(words.slice(0, count).join(' '));
    if (fragments.length === 0) return 0;
    for (const [start] of places(fragments, source.letters)) return start;
    return -1;
  };
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (placeOf(middle) === -1) high = middle - 1;
    else low = middle;
  }
  if (low < SHORTEST) return { until: null, page: '' };
  const start = placeOf(low);
  return {
    until: words.slice(Math.max(low - 6, 0), low).join(' '),
    page: labelsBetween(source, start, start + 1)[0] ?? '',
  };
}
