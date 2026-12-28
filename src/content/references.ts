/**
 * Inline references in prose.
 *
 * One syntax, two meanings:
 *
 *   [[person:ion-antonescu|Antonescu]]   a mention  -> link on the web, plain text in print
 *   [[place:iasi]]                       a mention  -> display defaults to the target's title
 *   [[cite:hooligan-year|45-47]]         a citation -> footnote on the web and in print
 *
 * A footnote in the author's own words is Pandoc's inline note, which may hold
 * references of its own:
 *
 *   ^[See also [[cite:hooligan-year|45]].]    a note -> footnote everywhere
 *
 * The editor's sidebar picker writes these; they are never typed by hand,
 * though they remain readable and typeable on purpose. Keying them to the slug
 * rather than to a database id means the Markdown stays meaningful in any
 * other editor and survives a title being corrected.
 *
 * `mention` and `citation` rows are PROJECTIONS of this text, rebuilt on every
 * save. Nothing else writes them. That is what makes "everywhere this person
 * is mentioned" trustworthy -- the listing cannot drift from what the prose
 * actually says.
 */

import { maskMarks } from './marks.js';

/** Kinds a reference may target. `cite` is a source referenced as a citation. */
export const REFERENCE_KINDS = [
  'person',
  'organization',
  'place',
  'event',
  'artifact',
  'source',
  'essay',
  'manuscript',
  'cite',
] as const;

export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

export function isReferenceKind(value: string): value is ReferenceKind {
  return (REFERENCE_KINDS as readonly string[]).includes(value);
}

/**
 * The reference pattern.
 *
 * The slug character class matches what `slugify` can produce, so a malformed
 * reference simply does not match and is left in the text as literal
 * characters rather than being half-interpreted. The display text excludes
 * `]` and newlines so a reference can never swallow the rest of a paragraph.
 */
export const REFERENCE_PATTERN =
  /\[\[([a-z_]{1,20}):([a-z0-9-]{1,190})(?:\|([^\]\n]{0,500}))?\]\]/g;

export interface ParsedReference {
  /** The kind as written, e.g. 'person' or 'cite'. */
  kind: ReferenceKind;
  /** The target's slug. For 'cite' this is a source's slug. */
  slug: string;
  /**
   * The pipe segment. For a mention this is the display text; for a citation
   * it is the locator ("45-47", "fond 12"). Undefined when omitted.
   */
  argument: string | undefined;
  /** The exact source text, so a replacement can be made verbatim. */
  raw: string;
  /** Character offset of `raw` in the source, for context extraction. */
  index: number;
}

/**
 * Extracts every well-formed reference, in document order.
 *
 * References with an unknown kind are skipped rather than reported: `[[a:b]]`
 * in prose about set notation is not an error, it is prose.
 */
export function parseReferences(markdown: string): ParsedReference[] {
  const found: ParsedReference[] = [];
  // The regex is module-level and stateful; a local clone avoids one call
  // leaking lastIndex into the next.
  const pattern = new RegExp(REFERENCE_PATTERN.source, 'g');

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    const [raw, kind, slug, argument] = match;
    if (kind === undefined || slug === undefined || !isReferenceKind(kind)) continue;

    found.push({
      kind,
      slug,
      argument: argument === undefined || argument.trim() === '' ? undefined : argument.trim(),
      raw,
      index: match.index,
    });
  }

  return found;
}

/**
 * The end of the written note opening at `start`, or -1 if there is no note.
 *
 * `start` is the index of `^[`; the result is the index of the bracket that
 * closes it. A note ends with its paragraph, so an unclosed `^[` costs one
 * paragraph's formatting rather than swallowing the rest of the chapter.
 *
 * The one definition of where a note ends: the web renderer, the Pandoc
 * rewrite and the snippets all ask here, so a note cannot be a footnote in one
 * and stray text in another.
 */
export function noteEnd(source: string, start: number): number {
  if (source.charCodeAt(start) !== 0x5e || source.charCodeAt(start + 1) !== 0x5b) return -1;

  const rest = source.slice(start);
  const paragraph = /\n[ \t\r]*\n/.exec(rest);
  const limit = paragraph === null ? source.length : start + paragraph.index;

  let depth = 1;
  let index = start + 2;
  while (index < limit) {
    const literal = literalEnd(source, index);
    if (literal !== -1 && literal <= limit) {
      index = literal;
      continue;
    }
    const character = source[index];
    if (character === '[') {
      depth += 1;
    } else if (character === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return -1;
}

/**
 * The end of whatever at `index` is to be read whole, or -1 if nothing is.
 *
 * An escaped character, a span or block of code, and one of our own references.
 * A bracket in any of them is not a bracket of the text around it: a page
 * written "45 [recto" would otherwise hold its note open, and a note cut in the
 * middle of a reference leaves a slug that nothing recognises any more.
 */
function literalEnd(source: string, index: number): number {
  const character = source[index];
  if (character === '\\') return Math.min(index + 2, source.length);

  if (character === '[') {
    const pattern = new RegExp(REFERENCE_PATTERN.source, 'y');
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    return match !== null && isReferenceKind(match[1] ?? '') ? pattern.lastIndex : -1;
  }

  if (character !== '`') return -1;
  let open = index;
  while (source[open] === '`') open += 1;
  const length = open - index;
  for (let from = open; ;) {
    const close = source.indexOf('`', from);
    if (close === -1) return open;
    let end = close;
    while (source[end] === '`') end += 1;
    if (end - close === length) {
      // Only a block of code, fenced by three or more, runs past a blank line.
      return length < 3 && /\n[ \t\r]*\n/.test(source.slice(open, close)) ? open : end;
    }
    from = end;
  }
}

/** A written note's text, as a half-open range between its brackets. */
export interface NoteRange {
  start: number;
  end: number;
}

/** Every written note in a body, in order. A note inside a note is its text. */
export function locateNotes(markdown: string): NoteRange[] {
  const notes: NoteRange[] = [];
  let index = 0;
  while (index < markdown.length) {
    const end = noteEnd(markdown, index);
    if (end !== -1) {
      notes.push({ start: index + 2, end });
      index = end + 1;
      continue;
    }
    const literal = literalEnd(markdown, index);
    index = literal === -1 ? index + 1 : literal;
  }
  return notes;
}

/** Whether a note says nothing. The Note button leaves one to be filled in. */
export function isBlankNote(text: string): boolean {
  return text.trim() === '';
}

/** Builds the canonical text form, which is what the picker inserts. */
export function formatReference(kind: ReferenceKind, slug: string, argument?: string): string {
  const trimmed = argument?.trim();
  // A display value containing ] or a newline would not parse back, so it is
  // dropped rather than written out to produce something unreadable.
  const safe =
    trimmed !== undefined && trimmed !== '' && !/[\]\n]/.test(trimmed) ? trimmed : undefined;
  return safe === undefined ? `[[${kind}:${slug}]]` : `[[${kind}:${slug}|${safe}]]`;
}

/**
 * The sentence a reference sits in, for backlink context.
 *
 * Sentence boundaries are approximated by looking for `.`, `!` or `?` followed
 * by whitespace. This is imperfect for abbreviations ("Dr. Ionescu") but the
 * result is only ever shown as context alongside a link, never used to make a
 * decision, so a slightly wide or narrow window costs nothing.
 */
export interface ContextOptions {
  /**
   * Resolved titles, keyed by `referenceKey`. Without it a reference that
   * carries no display text falls back to its slug, which reads badly.
   */
  titles?: ReadonlyMap<string, string> | undefined;
  maxLength?: number;
}

export function extractContext(
  body: string,
  bodyReference: ParsedReference,
  options: ContextOptions = {},
): string {
  // A reference inside a written note is quoted from the note; one in the text
  // is quoted without the notes that interrupt it.
  const { markdown, reference } = isolateNotes(maskMarks(body), bodyReference);
  const maxLength = options.maxLength ?? 300;
  // Rewrite references to their display text FIRST, tracking where this one
  // lands. Looking for sentence boundaries in the raw Markdown does not work:
  // a sentence commonly ends `.[[cite:x|45]]`, where the full stop is not
  // followed by whitespace and so is invisible to a boundary search.
  let readable = '';
  let cursor = 0;
  let anchorStart = -1;
  let anchorLength = 0;

  const pattern = new RegExp(REFERENCE_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(markdown)) !== null) {
    readable += markdown.slice(cursor, match.index);

    const kind = match[1] ?? '';
    const slug = match[2] ?? '';

    // A citation is a footnote marker, not prose: its argument is a locator
    // ("45-47"), which would read as nonsense dropped into a sentence.
    const display = !isReferenceKind(kind)
      ? match[0]
      : kind === 'cite'
        ? ''
        : match[3] !== undefined && match[3].trim() !== ''
          ? match[3].trim()
          : (options.titles?.get(referenceKey(kind, slug)) ?? slug.replace(/-/g, ' '));

    if (match.index === reference.index) {
      anchorStart = readable.length;
      anchorLength = display.length;
    }

    readable += display;
    cursor = match.index + match[0].length;
  }
  readable += markdown.slice(cursor);

  if (anchorStart === -1) anchorStart = 0;

  // A sentence ends at .!? followed by space, or at a line break -- which also
  // stops a snippet from running back into a heading above it.
  const before = readable.slice(0, anchorStart);
  const boundary = /(?:[.!?]\s|\n)(?![\s\S]*(?:[.!?]\s|\n))/.exec(before);
  const start = boundary === null ? 0 : boundary.index + boundary[0].length;

  const afterIndex = anchorStart + anchorLength;
  const trailing = /[.!?](?:\s|$)|\n/.exec(readable.slice(afterIndex));
  const end = trailing === null ? readable.length : afterIndex + trailing.index + 1;

  const snippet = readable
    .slice(start, end)
    // Flatten the remaining inline Markdown so the snippet reads as prose.
    .replace(/[*_`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return snippet.length > maxLength ? `${snippet.slice(0, maxLength - 1).trimEnd()}…` : snippet;
}

function isolateNotes(
  body: string,
  reference: ParsedReference,
): { markdown: string; reference: ParsedReference } {
  // A note whose edge falls inside a reference is left where it is. Cutting
  // there would leave half of a private slug behind for a public page to show.
  const references = parseReferences(body);
  const cuts = (position: number): boolean =>
    references.some(({ index, raw }) => position > index && position < index + raw.length);
  const notes = locateNotes(body).filter(
    (note) => !cuts(note.start - 2) && !cuts(note.start) && !cuts(note.end) && !cuts(note.end + 1),
  );
  const within = notes.find((note) => reference.index >= note.start && reference.index < note.end);
  if (within !== undefined) {
    return {
      markdown: body.slice(within.start, within.end),
      reference: { ...reference, index: reference.index - within.start },
    };
  }

  let markdown = '';
  let cursor = 0;
  let removed = 0;
  for (const note of notes) {
    markdown += body.slice(cursor, note.start - 2);
    cursor = note.end + 1;
    if (cursor <= reference.index) removed += cursor - (note.start - 2);
  }
  return {
    markdown: markdown + body.slice(cursor),
    reference: { ...reference, index: reference.index - removed },
  };
}

/**
 * A reference resolved against the database, for the viewer asking.
 *
 * `visible: false` means the target exists but the viewer may not see it. The
 * renderer must then emit the display text as plain text and nothing else --
 * no href, no title, no id. That is invariant 2 in CLAUDE.md.
 */
export interface ResolvedReferenceTarget {
  id: number;
  kind: string;
  slug: string;
  title: string;
  visible: boolean;
}

/** Lookup key for a resolution map: the kind as written plus the slug. */
export function referenceKey(kind: ReferenceKind, slug: string): string {
  // 'cite' targets a source, so both spellings resolve to the same row and
  // must share a key.
  return `${kind === 'cite' ? 'source' : kind}:${slug}`;
}

/** The content_item.kind a reference kind targets. */
export function targetKind(kind: ReferenceKind): string {
  return kind === 'cite' ? 'source' : kind;
}

/**
 * URL path segment for each content kind.
 *
 * Written out rather than pluralised by appending "s", which would produce
 * "/persons/". This map is the single definition of a kind's public URL, used
 * by the renderer, by `resolveReference` and by the route registrations, so a
 * path cannot be spelled two different ways in two places.
 */
export const KIND_PATHS: Readonly<Record<string, string>> = Object.freeze({
  person: 'people',
  organization: 'organizations',
  place: 'places',
  event: 'events',
  artifact: 'artifacts',
  source: 'sources',
  essay: 'essays',
  manuscript: 'manuscripts',
});

/** The content kind a URL segment addresses, or null if it addresses none. */
export function kindForPath(path: string): string | null {
  const found = Object.entries(KIND_PATHS).find(([, segment]) => segment === path);
  return found?.[0] ?? null;
}

/** URL path for a resolved target. */
export function referenceHref(kind: string, slug: string): string {
  const segment = KIND_PATHS[kind] ?? kind;
  return `/${segment}/${encodeURIComponent(slug)}`;
}
