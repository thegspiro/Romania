/**
 * Where the formatted things are in a piece of prose, for the writing screen.
 *
 * The screen shows a heading as a heading and a citation as its raised number
 * while the text underneath stays the Markdown it always was. It needs
 * positions for that, which a renderer throws away. This finds them, using the
 * same reference and note parsing as everything else.
 *
 * It runs in the browser, bundled by `scripts/vendor-assets.mjs`, so it must
 * import nothing that needs Node.
 *
 * This decides nothing about what a reader may see. Its only caller is the
 * administrator's own editor, looking at text they are writing.
 */
import { parseClaims, parseMarks, withoutPrivateMarks, type MarkKind } from './marks.js';
import { isBlankNote, locateNotes, parseReferences, type ParsedReference } from './references.js';

export interface CitedItem {
  from: number;
  to: number;
  slug: string;
  pages: string;
}

export type ProseToken =
  /** One footnote made of one or more citations written side by side. */
  | { type: 'cite'; from: number; to: number; number: number; items: CitedItem[] }
  /** A footnote in the author's own words. `number` is 0 while it is empty. */
  | { type: 'note'; from: number; to: number; number: number }
  /** A citation inside a written note, which has no number of its own. */
  | { type: 'cite-in-note'; from: number; to: number; slug: string; pages: string }
  /** A citation whose source does not exist, so it makes no footnote. */
  | { type: 'missing'; from: number; to: number; slug: string }
  /** A place the author marked as unfinished. */
  | { type: 'mark'; from: number; to: number; kind: MarkKind; code: string }
  /** Where the author makes one of their claims. */
  | { type: 'claim'; from: number; to: number; code: string }
  /** `textFrom` equals `textTo` when the reference has no wording of its own. */
  | { type: 'mention'; from: number; to: number; key: string; textFrom: number; textTo: number }
  | { type: 'heading'; from: number; to: number; level: number; textFrom: number }
  | { type: 'quote'; from: number; to: number; textFrom: number }
  | { type: 'strong' | 'em'; from: number; to: number; textFrom: number; textTo: number }
  /** The blank lines between two paragraphs. */
  | { type: 'gap'; from: number; to: number }
  /** A fenced block, shown as it is written. */
  | { type: 'block'; from: number; to: number };

const FENCE =
  /^ {0,3}(?!`+[^`\n]+`)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[^\S\n]*$|(?![\s\S]))/gm;
const TIMELINE = /^ {0,3}[`~]+[ \t]*timeline[ \t]*\n/i;
const CODE_SPAN = /`[^`\n]+`/g;
const HEADING = /^(#{1,6})[ \t]+(?=\S)[^\n]*$/gm;
const QUOTE = /^>[ \t]?[^\n]*$/gm;
const STRONG = /(?<!\\)\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/g;
const EM_STAR = /(?<![*\\\p{L}\p{N}])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\p{L}\p{N}])/gu;
const EM_LINE = /(?<![_\\\p{L}\p{N}])_(?=[^\s_])([^_\n]*?[^\s_])_(?![_\p{L}\p{N}])/gu;
const GAP = /(?<=[^\n])\n(?:[ \t]*\n)+(?=[^\n])/g;

const blank = (text: string, filler: string): string => text.replace(/[^\n]/g, filler);

/**
 * Every token, sorted by where it starts.
 *
 * `missing` holds the slugs of cited sources that do not exist. Only the
 * server knows those, and it does not number them, so neither may this.
 * `timelineNotes` holds how many footnotes each timeline block prints, in order,
 * which is as unknowable here: they are written in the accounts of its events.
 */
export function scanProse(
  markdown: string,
  missing: ReadonlySet<string> = new Set(),
  timelineNotes: readonly number[] = [],
): ProseToken[] {
  const tokens: ProseToken[] = [];
  const timelines: number[] = [];

  // Code is literal: nothing in it is a reference, a note or a heading.
  let prose = markdown.replace(FENCE, (block, _fence: string, at: number) => {
    tokens.push({ type: 'block', from: at, to: at + block.length });
    if (TIMELINE.test(block)) timelines.push(at);
    return blank(block, ' ');
  });
  prose = prose.replace(CODE_SPAN, (span) => blank(span, ' '));

  const notes = locateNotes(prose).map((range) => ({ from: range.start - 2, to: range.end + 1 }));
  const references = parseReferences(prose);
  let number = 0;
  let noteIndex = 0;

  let timelineIndex = 0;

  const passTimelinesUntil = (position: number): void => {
    while ((timelines[timelineIndex] ?? Infinity) < position) {
      number += timelineNotes[timelineIndex] ?? 0;
      timelineIndex += 1;
    }
  };

  const openNotesUntil = (position: number): void => {
    for (; noteIndex < notes.length; noteIndex += 1) {
      const note = notes[noteIndex]!;
      if (note.from >= position) break;
      passTimelinesUntil(note.from);
      // A private mark is not on the page, so a note of nothing else is empty.
      const empty = isBlankNote(withoutPrivateMarks(markdown.slice(note.from + 2, note.to - 1)));
      if (!empty) number += 1;
      tokens.push({ type: 'note', ...note, number: empty ? 0 : number });
    }
    passTimelinesUntil(position);
  };

  for (const reference of references) {
    const from = reference.index;
    const to = from + reference.raw.length;
    openNotesUntil(from);
    if (reference.kind !== 'cite') {
      tokens.push(mention(reference, from, to));
      continue;
    }

    const { slug } = reference;
    const pages = reference.argument ?? '';
    const note = notes[noteIndex - 1];
    if (missing.has(slug)) {
      tokens.push({ type: 'missing', from, to, slug });
    } else if (note !== undefined && from < note.to) {
      tokens.push({ type: 'cite-in-note', from, to, slug, pages });
    } else {
      // An empty note is not on the page, so it separates nothing.
      let last = tokens.length - 1;
      for (let token = tokens[last]; token?.type === 'note' && token.number === 0;) {
        last -= 1;
        token = tokens[last];
      }
      const previous = tokens[last];
      if (previous?.type === 'cite' && previous.to === from) {
        previous.items.push({ from, to, slug, pages });
        previous.to = to;
      } else {
        // A private mark or an empty note between two citations is not on the
        // page, so there the two are side by side and share a number. Here each
        // keeps its own place, because what is between them still has one.
        const between = previous?.type === 'cite' ? prose.slice(previous.to, from) : ' ';
        const shown = withoutPrivateMarks(`${between}[`).replace(/\^\[\s*\]/g, '');
        if (shown !== '[') number += 1;
        tokens.push({ type: 'cite', from, to, number, items: [{ from, to, slug, pages }] });
      }
    }
  }
  openNotesUntil(Infinity);

  const marks = parseMarks(prose);
  for (const { kind, code, index, length } of marks) {
    tokens.push({ type: 'mark', from: index, to: index + length, kind, code });
  }
  const claims = parseClaims(prose);
  for (const { code, index, length } of claims) {
    tokens.push({ type: 'claim', from: index, to: index + length, code });
  }

  // References are blanked with a letter, so emphasis around one still has
  // something to be around and a stray `*` in a slug's display text does not
  // pair with one outside it.
  const codes = [
    ...references.map(({ index, raw }) => ({ index, length: raw.length })),
    ...marks,
    ...claims,
  ];
  for (const { index, length } of codes) {
    prose = prose.slice(0, index) + 'x'.repeat(length) + prose.slice(index + length);
  }

  for (const match of prose.matchAll(HEADING)) {
    const textFrom = match.index + match[0].search(/[^#\s]/);
    tokens.push({
      type: 'heading',
      from: match.index,
      to: match.index + match[0].length,
      level: match[1]!.length,
      // "## #" has no text to find; the marks are then all there is.
      textFrom: textFrom < match.index ? match.index + match[0].length : textFrom,
    });
  }
  for (const match of prose.matchAll(QUOTE)) {
    tokens.push({
      type: 'quote',
      from: match.index,
      to: match.index + match[0].length,
      textFrom: match.index + (/^>[ \t]?/.exec(match[0])?.[0].length ?? 1),
    });
  }
  const emphasis = (type: 'strong' | 'em', pattern: RegExp, width: number): void => {
    prose = prose.replace(pattern, (whole, _inner: string, from: number) => {
      const to = from + whole.length;
      tokens.push({ type, from, to, textFrom: from + width, textTo: to - width });
      // The marks are spent, so `**bold**` is not also read as two italics.
      return 'x'.repeat(width) + whole.slice(width, -width) + 'x'.repeat(width);
    });
  };
  emphasis('strong', STRONG, 2);
  emphasis('em', EM_STAR, 1);
  emphasis('em', EM_LINE, 1);

  for (const match of prose.matchAll(GAP)) {
    tokens.push({ type: 'gap', from: match.index, to: match.index + match[0].length });
  }

  return tokens.sort((a, b) => a.from - b.from || b.to - a.to);
}

function mention(reference: ParsedReference, from: number, to: number): ProseToken {
  const bar = reference.raw.indexOf('|');
  const hasText = bar !== -1 && reference.argument !== undefined;
  return {
    type: 'mention',
    from,
    to,
    key: `${reference.kind}:${reference.slug}`,
    textFrom: hasText ? from + bar + 1 : to,
    textTo: hasText ? to - 2 : to,
  };
}
