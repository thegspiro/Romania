/**
 * The writing screen numbers footnotes itself, as they are typed. It has to
 * arrive at the numbers the page and the PDF will print.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderProse, type ReferenceTarget } from '../../src/content/markdown.js';
import { parseReferences, referenceKey, targetKind } from '../../src/content/references.js';
import { scanProse, type ProseToken } from '../../src/content/prose-tokens.js';
import { adminViewer } from '../../src/content/visibility.js';
import { timelineOf } from './timeline-entries.js';

function targetsFor(markdown: string, missing: ReadonlySet<string>): Map<string, ReferenceTarget> {
  const targets = new Map<string, ReferenceTarget>();
  for (const [index, reference] of parseReferences(markdown).entries()) {
    if (missing.has(reference.slug)) continue;
    targets.set(referenceKey(reference.kind, reference.slug), {
      id: index + 1,
      kind: targetKind(reference.kind),
      slug: reference.slug,
      title: reference.slug,
      visible: true,
      csl: { id: reference.slug, type: 'book', title: reference.slug },
    });
  }
  return targets;
}

const numbers = (tokens: ProseToken[]): number[] =>
  tokens.flatMap((token) =>
    (token.type === 'cite' || token.type === 'note') && token.number > 0 ? [token.number] : [],
  );

const shape = (markdown: string): string[] =>
  scanProse(markdown).map((token) => `${token.type}:${markdown.slice(token.from, token.to)}`);

describe('positions of formatted things in prose', () => {
  const shared = JSON.parse(
    readFileSync(new URL('../fixtures/written-notes.json', import.meta.url), 'utf8'),
  ) as { cases: { name: string; markdown: string; accounts?: string[] }[] };

  const cases: [string, string, string[], string[]?][] = [
    ...shared.cases.map((entry): [string, string, string[], string[]?] => [
      entry.name,
      entry.markdown,
      [],
      entry.accounts,
    ]),
    [
      'two timelines, with a note just before one',
      'a^[x]\n\n```timeline\n```\n\nb^[y] [[cite:a]]\n\n~~~ timeline\n~~~\n\nc[[cite:b]]',
      [],
      ['It was.[[cite:a]]', 'So.^[Yes.]'],
    ],
    ['side by side', 'A[[cite:a|1]][[cite:b]] B[[cite:a]] [[cite:b]]', []],
    ['a missing source', 'A[[cite:a]] B[[cite:gone]] C[[cite:b]][[cite:gone]][[cite:a]]', ['gone']],
    ['code', '`[[cite:a]]` and\n\n```\n^[no] [[cite:a]]\n```\n\nyes[[cite:b]] ^[yes]', []],
    ['notes around citations', '^[one] [[cite:a]]^[three [[cite:b]] x][[cite:b]]', []],
    ['an empty note between citations', 'a[[cite:a]]^[ ][[cite:b]] c[[cite:a]]', []],
    ['a note of one private mark', 'a^[[[come-back:abc12345]]] b[[cite:a]]', []],
    [
      'an empty note and a mark between citations',
      'a[[cite:a]]^[][[come-back:abc12345]][[cite:b]] c[[cite:a]]',
      [],
    ],
    [
      'an indented timeline',
      'a[[cite:a]]\n\n  ```timeline\n  from: 1989\n  ```\n\nb[[cite:b]]',
      [],
      ['One.[[cite:c]]'],
    ],
    [
      'a timeline shown inside a sample',
      '```\n  ```timeline\n  from: 1989\n```\n\nb[[cite:b]]',
      [],
    ],
    ['code in a line, not a sample', '``` `one` ```\n\n``` `two` ```\n\nb[[cite:b]]', []],
    ['unclosed and escaped notes', 'a ^[open\n\nb \\^[no] c[[cite:a]]', []],
  ];

  it.each(cases)('numbers footnotes as the page does: %s', (_name, markdown, absent, accounts) => {
    const missing = new Set(absent);
    const rendered = renderProse(markdown, {
      targets: targetsFor([markdown, ...(accounts ?? [])].join('\n'), missing),
      viewer: adminViewer(1),
      timelines: timelineOf(markdown, accounts),
    });
    // What the timelines print is not in the text, so it has no place there.
    const { timelineNotes } = rendered;
    const printed = rendered.footnotes.map((note) => note.number);
    const inTimelines = new Set(
      [...rendered.html.matchAll(/<div class="timeline".*?<\/div>/gs)].flatMap(([block]) =>
        [...block.matchAll(/id="fnref-(\d+)"/g)].map((match) => Number(match[1])),
      ),
    );
    // Two citations kept apart by something the page leaves out share a number.
    const shown = numbers(scanProse(markdown, missing, timelineNotes)).filter(
      (number, index, all) => number !== all[index - 1],
    );
    expect(shown).toEqual(printed.filter((number) => !inTimelines.has(number)));
  });

  it('finds headings, quotations and emphasis', () => {
    expect(shape('## Title\n\n> Quoted\n\nSome *slanted* and **heavy** text')).toEqual([
      'heading:## Title',
      'gap:\n\n',
      'quote:> Quoted',
      'gap:\n\n',
      'em:*slanted*',
      'strong:**heavy**',
    ]);
  });

  it('is not misled by stray marks', () => {
    expect(shape('2 * 3 * 4, snake_case_name, #nothashed, \\*literal\\*')).toEqual([]);
    expect(shape('**all heavy**')).toEqual(['strong:**all heavy**']);
    expect(shape('*[[person:x|A * B]] said*')).toEqual([
      'em:*[[person:x|A * B]] said*',
      'mention:[[person:x|A * B]]',
    ]);
  });

  it('says where a link keeps its wording', () => {
    const text = 'by [[person:x|the Marshal]] and [[place:y]]';
    const [worded, bare] = scanProse(text);
    expect(worded).toMatchObject({ type: 'mention', key: 'person:x' });
    if (worded?.type !== 'mention' || bare?.type !== 'mention') throw new Error('not mentions');
    expect(text.slice(worded.textFrom, worded.textTo)).toBe('the Marshal');
    expect(bare.textFrom).toBe(bare.textTo);
  });

  it('gives an empty note no number', () => {
    expect(scanProse('a^[] b[[cite:x]]')).toMatchObject([
      { type: 'note', number: 0 },
      { type: 'cite', number: 1 },
    ]);
  });

  it('keeps every position inside a long text honest', () => {
    const piece = '## H\n\nText ^[n *i* [[cite:a|3]]] *em* [[person:x|N]].[[cite:a]]\n\n';
    const text = piece.repeat(400);
    const started = performance.now();
    const tokens = scanProse(text);
    expect(performance.now() - started).toBeLessThan(500);
    for (const token of tokens) {
      if (token.type === 'cite') expect(text.slice(token.from, token.to)).toBe('[[cite:a]]');
      if (token.type === 'note') expect(text.slice(token.from, token.from + 2)).toBe('^[');
    }
    expect(numbers(tokens)).toHaveLength(800);
  });
});
