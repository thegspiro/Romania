/** A passage on its way from a source into the text. */
import { describe, expect, it } from 'vitest';
import { pageRange, quotation } from '../../src/content/quotation.js';
import { renderProse } from '../../src/content/markdown.js';
import { ANONYMOUS } from '../../src/content/visibility.js';

/** The text of a page: whatever stands outside its tags. */
const outsideTags = (html: string): string =>
  html
    .split('<')
    .map((part, index) => (index === 0 ? part : part.slice(part.indexOf('>') + 1)))
    .join('');

const visible = (markdown: string): string =>
  outsideTags(
    renderProse(markdown, { targets: new Map(), viewer: ANONYMOUS }).html.replace(
      /<sup.*?<\/sup>/gs,
      '',
    ),
  )
    .replace(/\[Reference withheld\]/g, '')
    .trim();

describe('quoting a passage', () => {
  it('runs on in the sentence, with its citation after the closing mark', () => {
    expect(quotation(' It was\n over. ', 'a-book', '45')).toEqual({
      markdown: '“It was over.”[[cite:a-book|45]]',
      block: false,
    });
    expect(quotation('Over.', 'a-book', '').markdown).toBe('“Over.”[[cite:a-book]]');
  });

  it('turns the marks inside it into single ones', () => {
    expect(quotation('He said “no” and "never".', 'b', '1').markdown).toBe(
      '“He said ‘no’ and ‘never’.”[[cite:b|1]]',
    );
  });

  it('stands apart when it is long or has more than one paragraph', () => {
    const two = quotation('One “here”.\n\nTwo.', 'b', '4-5');
    expect(two).toEqual({ markdown: '> One “here”.\n>\n> Two.[[cite:b|4-5]]', block: true });
    expect(quotation(Array(99).fill('word').join(' '), 'b', '1').block).toBe(false);
    expect(quotation(Array(100).fill('word').join(' '), 'b', '1').block).toBe(true);
  });

  it.each([
    'A *star*, an under_score_ and `code`',
    'See [1] and [[person:x]] and ^[not a note]',
    '1. A numbered line',
    '# Not a heading',
    '- Not a list',
    'A <b>tag</b> & a \\ backslash',
    '~~~ not a fence',
  ])('says exactly what the source says: %j', (text) => {
    const { markdown } = quotation(`${text}\n\nSecond.`, 'b', '1');
    const shown = visible(markdown)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
    expect(shown).toBe(`${text}\nSecond.`);
  });

  it('gives a page range only when both ends are printed', () => {
    expect(pageRange('45', '45')).toBe('45');
    expect(pageRange('45', '46')).toBe('45-46');
    // Facing pages scanned together carry both numbers.
    expect(pageRange('198–199', '198–199')).toBe('198–199');
    expect(pageRange('198–199', '201')).toBe('198-201');
    expect(pageRange('197', '198–199')).toBe('197-199');
    expect(pageRange('xii–xiii', 'xiv')).toBe('xii-xiv');
    // Numbered by appendix: the dash is part of the number.
    expect(pageRange('A-12', 'A-13')).toBe('A-12 to A-13');
    expect(pageRange('C-12', '45')).toBe('C-12 to 45');
    expect(pageRange('', '46')).toBe('');
    expect(pageRange('', '')).toBe('');
  });
});
