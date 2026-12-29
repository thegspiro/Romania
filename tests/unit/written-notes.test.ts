/**
 * Footnotes: numbering, short forms, and notes in the author's own words.
 *
 * The page and the compiled document render through different programs, so the
 * cases are shared with the worker's suite, which runs Pandoc over the same
 * file. One that printed a different note from the other would fail here or
 * there.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CslItem } from '../../src/citations/csl.js';
import {
  referencesToPandoc,
  timelinesToPandoc,
  WITHHELD_IN_PANDOC,
} from '../../src/content/manuscripts.js';
import {
  combinedFootnote,
  countWords,
  renderFragment,
  renderProse,
  type ReferenceTarget,
} from '../../src/content/markdown.js';
import { extractContext, locateNotes, parseReferences } from '../../src/content/references.js';
import { ANONYMOUS } from '../../src/content/visibility.js';
import { timelineOf } from './timeline-entries.js';

interface Fixture {
  references: CslItem[];
  cases: {
    name: string;
    markdown: string;
    pandoc: string;
    notes: string[];
    accounts?: string[];
  }[];
}
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/written-notes.json', import.meta.url), 'utf8'),
) as Fixture;

const targets = new Map<string, ReferenceTarget>(
  fixture.references.map((csl, index) => [
    `source:${csl.id}`,
    { id: index + 1, kind: 'source', slug: csl.id, title: String(csl.title), visible: true, csl },
  ]),
);
const citable = new Set(fixture.references.map((item) => item.id));

const render = (markdown: string, map = targets, accounts: string[] = []) =>
  renderProse(markdown, {
    targets: map,
    viewer: ANONYMOUS,
    timelines: timelineOf(markdown, accounts),
  });
const plain = (html: string): string =>
  html
    .split(/<[^>]*>/)
    .join('')
    .replace(/&quot;/g, '"');

describe('footnotes agree between the page and the compiled document', () => {
  for (const example of fixture.cases) {
    it(example.name, () => {
      const { markdown, accounts } = example;
      expect(render(markdown, targets, accounts).footnotes.map((note) => plain(note.html))).toEqual(
        example.notes,
      );
      const written = timelinesToPandoc(markdown, timelineOf(markdown, accounts));
      expect(referencesToPandoc(written, new Map(), new Map(), citable)).toBe(example.pandoc);
    });
  }
});

describe('written notes', () => {
  it('puts a number in the text and nothing else of the note', () => {
    const result = render('Text.^[An aside.] More.');
    expect(result.html).toContain('<a href="#fn-1" id="fnref-1">1</a>');
    expect(result.html).not.toContain('An aside');
    expect(result.footnotes[0]?.html).toBe('An aside.');
  });

  it('escapes HTML in a note', () => {
    const { footnotes } = render('T.^[<script>alert(1)</script>]');
    expect(footnotes[0]?.html).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('sets emphasis and links inside a note', () => {
    expect(render('T.^[A *stressed* word.]').footnotes[0]?.html).toBe('A <em>stressed</em> word.');
  });

  it('withholds a private person and a private source named only in a note', () => {
    const map = new Map<string, ReferenceTarget>([
      ...targets,
      [
        'person:maria-doe',
        { id: 8, kind: 'person', slug: 'maria-doe', title: 'Maria Doe', visible: false },
      ],
      [
        'source:hidden-file',
        {
          id: 9,
          kind: 'source',
          slug: 'hidden-file',
          title: 'Hidden File',
          visible: false,
          csl: { ...fixture.references[0]!, id: 'hidden-file', title: 'Hidden File' },
        },
      ],
    ]);
    const result = render('T.^[Told by [[person:maria-doe]], see [[cite:hidden-file|4]].]', map);
    const everything = JSON.stringify(result);

    expect(everything).not.toMatch(/maria-doe|Maria Doe|hidden-file|Hidden File/);
    expect(result.footnotes[0]?.html.match(/Reference withheld/g)).toHaveLength(2);
    expect(result.bibliography).toEqual([]);

    expect(
      referencesToPandoc(
        'T.^[See [[cite:hidden-file|4]] and [[person:maria-doe]].]',
        new Map(),
        new Map([['person:maria-doe', WITHHELD_IN_PANDOC]]),
        citable,
      ),
    ).toBe(`T.^[See ${WITHHELD_IN_PANDOC} and ${WITHHELD_IN_PANDOC}.]`);
  });

  it('lists a source cited only in a note in the bibliography', () => {
    expect(render('T.^[See [[cite:hooligan-year]].]').bibliography).toHaveLength(1);
  });

  it('leaves an unclosed, escaped or quoted-as-code note alone', () => {
    for (const markdown of ['T.^[never closed\n\nNext]', 'T.\\^[x]', '`^[x]`']) {
      expect(render(markdown).footnotes).toEqual([]);
    }
  });

  it('treats a note inside a note as text', () => {
    expect(render('T.^[outer ^[inner] end]').footnotes).toHaveLength(1);
  });

  it('shows a note in parentheses where there is no foot of the page', () => {
    expect(renderFragment('An abstract.^[With an aside.]')).toContain(' (With an aside.)');
  });

  it('starts each text with a full note, whatever was rendered before', () => {
    const once = render('A.[[cite:hooligan-year|45]]').footnotes[0]?.html;
    render('A.[[cite:hooligan-year|45]] B.[[cite:hooligan-year|46]]');
    expect(render('A.[[cite:hooligan-year|45]]').footnotes[0]?.html).toBe(once);
    expect(once).toContain('Maria Ionescu');
  });

  it('keeps a title’s stray bracket from ending the note in the compiled document', () => {
    expect(
      referencesToPandoc(
        'T.^[On [[person:x]] again.]',
        new Map(),
        new Map([['person:x', 'A] B']]),
        citable,
      ),
    ).toBe('T.^[On A\\] B again.]');
  });

  it('counts the words of a note', () => {
    expect(countWords('Two words.^[Three more words.]')).toBe(5);
  });

  it('finds notes with references and escapes inside them', () => {
    const text = 'a^[b [[cite:x|1]] \\] c] d^[e]';
    expect(locateNotes(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      'b [[cite:x|1]] \\] c',
      'e',
    ]);
  });
});

describe('the footnotes of an event in a timeline', () => {
  it.each([
    ['nothing cited', 'Text only.', ''],
    [
      'the same page twice',
      'A[[cite:a|1]] B[[cite:a|1]] C[[cite:a|2]]',
      '[[cite:a|1]][[cite:a|2]]',
    ],
    ['code and links are not notes', '`[[cite:a]]` [[person:b]]', ''],
    ['an empty note, and one of a private mark', 'A^[ ] B^[[[come-back:a1]]]', ''],
    ['a note over two lines', 'A^[One\ntwo.]', '^[One two.]'],
    ['a note that ends its own sentence', 'A^[“Why?”][[cite:a]]', '^[“Why?” [[cite:a]].]'],
  ])('are one: %s', (_name, account, expected) => {
    expect(combinedFootnote(account)).toBe(expected);
  });

  it('withhold a source the reader may not see', () => {
    const block = '```timeline\n```';
    const hidden = { ...targets.get('source:hooligan-year')!, visible: false };
    const map = new Map([['source:hooligan-year', hidden]]);
    const result = render(block, map, ['A.[[cite:hooligan-year|4]]']);
    expect(result.html).toContain('</a> <span class="reference-withheld">[Reference withheld]');
    expect(JSON.stringify(result)).not.toMatch(/Hooligan|hooligan-year/);
    expect(result.bibliography).toEqual([]);
    expect(result.timelineNotes).toEqual([0]);
  });
});

describe('the sentence quoted around a reference', () => {
  const context = (markdown: string, index = 0): string =>
    extractContext(markdown, parseReferences(markdown)[index]!);

  it('leaves out notes that interrupt it', () => {
    expect(context('Then.^[Not. Here.] The [[person:a|Marshal]]^[An aside.] left.')).toBe(
      'The Marshal left.',
    );
  });

  it('quotes the note when the reference is inside it', () => {
    expect(context('Text here.^[Told by [[person:a|Maria]] later.] More.')).toBe(
      'Told by Maria later.',
    );
  });

  it('never cuts a reference in two, wherever a note opens or closes', () => {
    // The titles stand for what the save works out: this person is private.
    const titles = new Map([['person:maria-doe', 'someone']]);
    const pieces = [
      ' [[person:maria-doe]] ',
      '[[person:maria-doe|a ^[ b]]',
      '[[person:maria-doe|page [2]]',
      '[[cite:maria-doe|45 [recto]]',
      '[[person:a|A]]',
      '^[',
      ']',
      '[',
      '`',
      '\\',
      ' text. ',
    ];
    // Every way of putting four of them in a row around a public name.
    for (let choice = 0; choice < pieces.length ** 4; choice += 1) {
      let rest = choice;
      const chosen = Array.from({ length: 4 }, () => {
        const piece = pieces[rest % pieces.length]!;
        rest = Math.floor(rest / pieces.length);
        return piece;
      });
      const markdown = [...chosen.slice(0, 2), '[[person:a|A]]', ...chosen.slice(2)].join('');
      for (const reference of parseReferences(markdown)) {
        expect(extractContext(markdown, reference, { titles }), markdown).not.toMatch(/maria-doe/);
      }
    }
  });
});

describe('labels inside a compiled note', () => {
  const compile = (label: string): string =>
    referencesToPandoc(
      '^[See [[person:x]] here.]',
      new Map(),
      new Map([['person:x', label]]),
      new Set(),
    );

  it.each([
    ['a [b', 'a \\[b'],
    ['a \\[b', 'a \\[b'],
    ['a \\\\[b', 'a \\\\\\[b'],
    ['ends in \\', 'ends in \\\\'],
  ])('escapes a bracket once: %s', (label, expected) => {
    expect(compile(label)).toBe(`^[See ${expected} here.]`);
  });
});
