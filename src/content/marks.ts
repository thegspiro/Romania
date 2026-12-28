/**
 * Marks left in the text: how they are written and what others see of them.
 *
 *   [[source-needed:k7f2m9qd]]   a claim or quotation still waiting for its source
 *   [[come-back:k7f2m9qd]]       a place that is not finished
 *   [[re-edit:k7f2m9qd]]         a passage that needs another pass
 *
 * The letters after the colon tie a mark to the author's private note on it.
 * The hyphen keeps a mark from ever being read as a reference, whose kinds are
 * letters and underscores.
 *
 * What everybody sees is decided here, once, for the page, the reviewer's
 * link, the compiled document and the export: "[source needed]" is printed,
 * because a reader must not take a placeholder for evidence, and the other two
 * are taken out as if they had never been typed.
 *
 * No imports: the writing screen bundles this file for the browser.
 */

export const MARK_KINDS = ['source-needed', 'come-back', 're-edit'] as const;
export type MarkKind = (typeof MARK_KINDS)[number];

export const MARK_LABELS: Readonly<Record<MarkKind, string>> = Object.freeze({
  'source-needed': 'Source needed',
  'come-back': 'Come back',
  're-edit': 'Re-edit',
});

const MARK = /\[\[(source-needed|come-back|re-edit):([a-z0-9]{1,16})\]\]/g;

export interface ParsedMark {
  kind: MarkKind;
  code: string;
  index: number;
  length: number;
}

export function isMarkCode(value: string): boolean {
  return /^[a-z0-9]{1,16}$/.test(value);
}

export function parseMarks(markdown: string): ParsedMark[] {
  return [...markdown.matchAll(MARK)].map((match) => ({
    kind: match[1] as MarkKind,
    code: match[2]!,
    index: match.index,
    length: match[0].length,
  }));
}

export function countSourceNeeded(markdown: string): number {
  return parseMarks(markdown).filter((mark) => mark.kind === 'source-needed').length;
}

/**
 * The text as anybody but its author may read it.
 *
 * Brackets are escaped, because "[source needed]" straight after a citation is
 * a reference link to Pandoc and before a parenthesis is a link to both
 * renderers. Lines are never joined or removed, so a paragraph keeps the
 * number a backlink knows it by.
 */
export function withoutPrivateMarks(markdown: string): string {
  return markdown.replace(
    /([ \t]*)\[\[(source-needed|come-back|re-edit):[a-z0-9]{1,16}\]\]/g,
    (whole, space: string, kind: string, at: number) => {
      if (kind === 'source-needed') return `${space}\\[source needed\\]`;
      // The space that set the mark off goes with it when what follows brings
      // its own, or wants none.
      return /[^\s.,;:!?)\]]/.test(markdown.charAt(at + whole.length)) ? space : '';
    },
  );
}

/**
 * The text with every mark printed, for a copy its author will mark up by hand.
 *
 * Never for anybody else. The notes on the marks are not in the text and are
 * not printed here either.
 */
export function withPrintedMarks(markdown: string): string {
  return markdown.replace(
    MARK,
    (_whole, kind: MarkKind) =>
      `[\\[${MARK_LABELS[kind].toLowerCase()}\\]]{.dsp-mark .dsp-${kind}}`,
  );
}

/**
 * The text with marks made harmless and nothing moved.
 *
 * For snippets, which are cut by position. A source-needed mark becomes the
 * words a reader sees, padded to the length of the code it replaces.
 */
export function maskMarks(markdown: string): string {
  return markdown.replace(MARK, (whole, kind: string) =>
    kind === 'source-needed' ? '[source needed]'.padEnd(whole.length) : ' '.repeat(whole.length),
  );
}

/** The text with every mark gone, for counting words. */
export function dropMarks(markdown: string): string {
  return withoutPrivateMarks(markdown).replace(/[ \t]*\\\[source needed\\\]/g, '');
}

/** The words leading up to a mark, from the start of its paragraph at most. */
export function markContext(markdown: string, index: number): string {
  const before = maskMarks(markdown).slice(Math.max(index - 1200, 0), index);
  const words = before
    .slice(before.lastIndexOf('\n\n') + 1)
    .replace(
      /\[\[[a-z_]+:([a-z0-9-]+)(?:\|([^\]\n]*))?\]\]/g,
      (raw, slug: string, text?: string) =>
        raw.startsWith('[[cite:') ? '' : (text ?? slug.replace(/-/g, ' ')),
    )
    .replace(/\^\[|[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    // Padding from the mask, which kept positions and is no longer needed.
    .replace(/ (?=[.,;:!?])/g, '')
    .trim();
  return words.length > 140 ? `…${words.slice(-139).trimStart()}` : words;
}
