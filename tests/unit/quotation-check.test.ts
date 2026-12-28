/** Comparing quotations with the text of their source. Every text is invented. */
import { describe, expect, it } from 'vitest';
import {
  checkQuotation,
  findQuotations,
  pagesNamed,
  preparePages,
} from '../../src/content/quotation-check.js';
import { quotation } from '../../src/content/quotation.js';

const source = preparePages([
  { label: '', body: 'A cover page.' },
  { label: '45', body: 'The office said “no” to the order. It was not re-\npeated in Iași that' },
  { label: '46', body: 'evening. Nobody was told. The office said nothing more.' },
  { label: '47', body: 'It was a quiet winter. Nobody was told.' },
]);
const check = (passage: string, locator?: string) => checkQuotation(passage, locator, source);

describe('finding quotations', () => {
  it('takes each with the citations that follow it in its paragraph', () => {
    expect(
      findQuotations(
        'He wrote “one two three” and "four five six."[[cite:a|4]] [[cite:b]] Then “seven eight nine”.\n\n' +
          'Next.[[cite:c|1]]\n\n„Zece unu doi”^[See [[cite:d|2]].]',
      ),
    ).toEqual([
      {
        passage: 'one two three',
        citations: [
          { slug: 'a', locator: '4' },
          { slug: 'b', locator: undefined },
        ],
      },
      {
        passage: 'four five six.',
        citations: [
          { slug: 'a', locator: '4' },
          { slug: 'b', locator: undefined },
        ],
      },
      { passage: 'Zece unu doi', citations: [{ slug: 'd', locator: '2' }] },
    ]);
  });

  it('takes a block whole, without its formatting, and leaves a short phrase', () => {
    expect(
      findQuotations(
        'Before:\n> The *first* line [[come-back:aaaa1111]]\n>\n> and [[person:x|Popa]] too.[[cite:a|4]]\n\n' +
          'A “quiet winter” here.[[cite:a|4]]',
      ),
    ).toEqual([
      { passage: 'The first line and Popa too.', citations: [{ slug: 'a', locator: '4' }] },
    ]);
  });
});

describe('comparing one with its source', () => {
  it.each<[string, string | undefined]>([
    ['The office said ‘no’ to the order.', '45'],
    ['the office said "no" to the order', 'pp. 45-46'],
    ['It was not repeated in Iasi that evening', '45–46'],
    ['[T]he office … was not repeated', '45'],
    ['The office . . . [never] told', '45-6'],
    ['Nobody was told', '47'],
    ['A cover page', '12'],
    ['A quiet winter', undefined],
    ['Nobody was told', 'chap. 2'],
  ])('%s (%s) matches', (passage, locator) => {
    expect(check(passage, locator)).toEqual({ result: 'matches' });
  });

  it('says where the words are when the page is another one', () => {
    expect(check('Nobody was told', '45')).toEqual({ result: 'elsewhere', pages: '46' });
    expect(check('repeated in Iași that evening', '47')).toEqual({
      result: 'elsewhere',
      pages: '45–46',
    });
  });

  it('says how far they agree when they do not', () => {
    expect(check('The office said no to the request', '45')).toEqual({
      result: 'differs',
      until: 'The office said no to the',
      page: '45',
    });
    expect(check('Something else entirely', '45')).toEqual({
      result: 'differs',
      until: null,
      page: '',
    });
    // The parts are all there, in the wrong order.
    expect(check('Nobody was told … no to the order', '45').result).toBe('differs');
  });

  it('takes either number of two pages scanned together', () => {
    const facing = preparePages([{ label: '198–199', body: 'Nobody was told.' }]);
    for (const locator of ['198', '199', '198–199', '190-201']) {
      expect(checkQuotation('Nobody was told', locator, facing).result, locator).toBe('matches');
    }
    expect(checkQuotation('Nobody was told', '200', facing).result).toBe('elsewhere');
  });

  it('agrees with what the Quote button writes', () => {
    const passage =
      'The office said “no” to the order. It was not repeated [in Iași] that evening.';
    for (const text of [passage, `${passage}\n\n${passage}`]) {
      const { markdown } = quotation(text, 'a', '9');
      const [found] = findQuotations(markdown);
      expect(
        checkQuotation(found!.passage, '9', preparePages([{ label: '9', body: text }])),
      ).toEqual({ result: 'matches' });
    }
  });
});

it.each<[string, string[] | null]>([
  ['45', ['45']],
  ['pp. 45-47, 50', ['45', '46', '47', '50']],
  ['123–25', ['123', '124', '125']],
  ['xii', ['xii']],
  ['45n3', ['45']],
  ['fond 12', null],
  ['chap. 2', null],
])('reads the pages in "%s"', (locator, expected) => {
  const pages = pagesNamed(locator);
  expect(pages === null ? null : [...pages].sort()).toEqual(expected);
});
