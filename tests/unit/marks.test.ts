/**
 * Marks in the text, and what anybody but the author sees of them.
 */
import { describe, expect, it } from 'vitest';
import {
  countSourceNeeded,
  lastSentence,
  markContext,
  maskMarks,
  parseClaims,
  parseMarks,
  withPrintedMarks,
  withoutPrivateMarks,
} from '../../src/content/marks.js';
import {
  blockAnchorsFor,
  countWords,
  renderFragment,
  renderProse,
} from '../../src/content/markdown.js';
import { extractContext, parseReferences } from '../../src/content/references.js';
import { scanProse } from '../../src/content/prose-tokens.js';
import { ANONYMOUS } from '../../src/content/visibility.js';

const render = (markdown: string): string =>
  renderProse(markdown, { targets: new Map(), viewer: ANONYMOUS }).html;

describe('claims in the text', () => {
  it('are their own thing, neither a mark nor a reference', () => {
    const text = 'I say so. [[my-claim:c1]] More.';
    expect(parseClaims(text)).toEqual([{ code: 'c1', index: 10, length: 15 }]);
    expect(parseMarks(text)).toEqual([]);
    expect(parseReferences(text)).toEqual([]);
    expect(scanProse(text)).toContainEqual({ type: 'claim', from: 10, to: 25, code: 'c1' });
  });

  it('leave no trace, even in the copy that prints the author’s marks', () => {
    const text = 'I say so. [[my-claim:c1]] More [[my-claim:c2]]. [[re-edit:a1]]';
    expect(withoutPrivateMarks(text)).toBe('I say so. More.');
    expect(withPrintedMarks(text)).toBe('I say so. More. [\\[re-edit\\]]{.dsp-mark .dsp-re-edit}');
    expect(maskMarks(text)).toHaveLength(text.length);
    expect(maskMarks(text)).not.toContain('claim');
    expect(countWords(text)).toBe(4);
  });

  it.each([
    ['First one. The second stands.', 'The second stands.'],
    ['He told the U.S. Embassy so.', 'He told the U.S. Embassy so.'],
    ['It was J. Smith and Dr. Popa who said it.', 'It was J. Smith and Dr. Popa who said it.'],
    ['He asked “why?” Then [[person:ana-b|Ana]] left.[[cite:x|4]]', 'Then Ana left.'],
    ['Old paragraph.\n\nNew *one* here', 'New one here'],
    ['Done in 1989. [[come-back:a]] So it ended', 'So it ended'],
    ['', ''],
  ])('start as the last sentence: %j', (text, sentence) => {
    expect(lastSentence(text)).toBe(sentence);
  });
});

describe('marks in the text', () => {
  it('are found by kind and code, and are never references', () => {
    const text = 'A claim [[source-needed:k7f2]]. More [[come-back:b2]] and [[re-edit:c3]].';
    expect(parseMarks(text).map(({ kind, code }) => [kind, code])).toEqual([
      ['source-needed', 'k7f2'],
      ['come-back', 'b2'],
      ['re-edit', 'c3'],
    ]);
    expect(parseReferences(text)).toEqual([]);
    expect(countSourceNeeded(text)).toBe(1);
  });

  it.each([
    ['A sentence [[come-back:a1]].', 'A sentence.'],
    ['A sentence. [[re-edit:a1]]', 'A sentence.'],
    ['One [[come-back:a1]] two.', 'One two.'],
    ['One[[come-back:a1]] two.', 'One two.'],
    ['One [[come-back:a1]]two.', 'One two.'],
    ['[[come-back:a1]] Starts here.', ' Starts here.'],
    ['One [[come-back:a1]] [[re-edit:b1]] two.', 'One two.'],
    ['One.[[come-back:a1]]\n\nTwo.', 'One.\n\nTwo.'],
    ['One.\n\n[[come-back:a1]]\n\nTwo.', 'One.\n\n\n\nTwo.'],
  ])('leaves no trace of a private mark: %j', (written, shown) => {
    expect(withoutPrivateMarks(written)).toBe(shown);
  });

  it('prints a missing source in words, whatever stands beside it', () => {
    expect(render('A claim [[source-needed:k7f2]].')).toContain('A claim [source needed].');
    // Unescaped, each of these would be read as a link.
    expect(render('A claim [[source-needed:k7f2]](1989)')).toContain('[source needed](1989)');
    expect(render('A claim [[source-needed:a]][[source-needed:b]]')).toContain(
      '[source needed][source needed]',
    );
    expect(renderFragment('An abstract [[source-needed:k7f2]] [[come-back:x]]')).toContain(
      '>An abstract [source needed]</p>',
    );
  });

  it('prints a missing source inside a written note, and ends the note where it ended', () => {
    const page = renderProse('Text.^[See the cable [[source-needed:k7f2]].] After.', {
      targets: new Map(),
      viewer: ANONYMOUS,
    });
    expect(page.footnotes[0]?.html).toContain('See the cable [source needed].');
    expect(page.html).toContain('After.');
    expect(page.html).not.toContain('k7f2');
  });

  it('keeps the numbering a backlink lands on the same as the page', () => {
    const written = 'One.\n\n[[come-back:a1]]\n\nThree [[person:x|X]].';
    const html = render(written);
    const [anchor] = blockAnchorsFor(written, [written.indexOf('[[person')]);
    expect(html).toContain(`id="p${anchor}">Three`);
  });

  it('never lets a code into the context shown on another page', () => {
    const written = 'Before [[come-back:secret1]] that [[person:x|X]] said [[source-needed:zz9]].';
    const [reference] = parseReferences(written);
    const context = extractContext(written, reference!);
    expect(context).not.toMatch(/secret1|zz9|come-back/);
    expect(context).toContain('[source needed]');
  });

  it('masks without moving anything', () => {
    const written = 'A [[come-back:a1]] b [[source-needed:k7f2]] c';
    expect(maskMarks(written)).toHaveLength(written.length);
    expect(maskMarks(written).endsWith(' c')).toBe(true);
    expect(maskMarks(written).indexOf(' b ')).toBe(written.indexOf(' b '));
  });

  it('does not count as words', () => {
    expect(countWords('One two [[source-needed:k7f2]] three [[come-back:a1]].')).toBe(3);
  });

  it('says what a mark is about in readable words', () => {
    const written =
      'Earlier paragraph.\n\nThen [[person:ion-x|Ion]] wrote *this*[[cite:book|4]] [[come-back:a1]] and more.';
    expect(markContext(written, written.indexOf('[[come-back'))).toBe('Then Ion wrote this');
    const second = 'A claim [[source-needed:k7f2]]. More [[come-back:a1]]';
    expect(markContext(second, second.indexOf('[[come-back'))).toBe(
      'A claim [source needed]. More',
    );
  });

  it('is one solid thing on the writing page, and shares no number with a citation', () => {
    const written = 'A[[cite:a]] [[come-back:a1]] and b[[cite:b]].';
    const tokens = scanProse(written);
    expect(tokens.filter((token) => token.type === 'mark')).toEqual([
      { type: 'mark', from: 12, to: 28, kind: 'come-back', code: 'a1' },
    ]);
    expect(tokens.flatMap((token) => (token.type === 'cite' ? [token.number] : []))).toEqual([
      1, 2,
    ]);
    // Taken out, these two citations stand side by side and share a note.
    expect(
      scanProse('A[[cite:a]][[come-back:a1]][[cite:b]].').flatMap((token) =>
        token.type === 'cite' ? [token.number] : [],
      ),
    ).toEqual([1, 1]);
  });
});
