/**
 * The final check over a whole manuscript, against a real database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  databaseAvailable,
  getPage,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay, makeManuscript, makeSource } from './fixtures.js';
import { execute } from '../../src/db/pool.js';
import { runFinalCheck, type FinalCheck } from '../../src/content/final-check.js';
import { addSection, findManuscriptById, type SectionRole } from '../../src/content/manuscripts.js';
import { addPage } from '../../src/content/source-text.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('the final check', () => {
  let harness: Harness;
  let viewer: ReturnType<typeof adminViewer>;
  let manuscript: number;

  beforeAll(async () => {
    harness = await createHarness();
    viewer = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    manuscript = await makeManuscript(harness.pool, 'Dissertation', 'public');
  });

  async function place(
    title: string,
    body: string,
    role: SectionRole = 'body',
    depth = 0,
  ): Promise<number> {
    const { id } = await makeEssay(harness.pool, title, 'private', body);
    await addSection(harness.pool, manuscript, id, { depth, role });
    return id;
  }

  const run = async (): Promise<FinalCheck> =>
    runFinalCheck(
      harness.pool,
      viewer,
      (await findManuscriptById(harness.pool, manuscript, viewer))!,
    );

  it('lists marks, empty parts and pieces, and references that lead nowhere', async () => {
    const one = await place(
      'One',
      'A claim [[source-needed:aaaa1111]] here.[[cite:nothing-here|4]] By [[person:nobody]].',
    );
    await place('Two', ' ');
    await place('Three', '');
    await place('Three a', 'Text.', 'body', 1);
    const check = await run();

    expect(check.marks).toEqual([
      {
        place: { title: 'One', item: { kind: 'essay', id: one } },
        kind: 'source-needed',
        code: 'aaaa1111',
        context: 'A claim',
      },
    ]);
    expect(check.broken.map(({ target }) => target)).toEqual(['nothing-here', 'nobody']);
    expect(check.emptyPieces.map(({ title }) => title)).toEqual(['Two']);
    expect(check.emptyParts).toContain('Dedication');
    expect(check.emptyParts).not.toContain('Contents');
  });

  it('reads the footnotes a timeline prints for its events, and nothing else of them', async () => {
    await place('One', '```timeline\nfrom: 1989\n```');
    const event = await makeEntity(harness.pool, 'event', 'The Trial', 'private', {
      startDate: '1989-12-25',
      startPrecision: 'day',
      bodyMarkdown: 'By [[person:nobody]].[[cite:nothing-here|4]]',
    });
    const check = await run();
    expect(check.broken).toEqual([
      {
        place: { title: 'The Trial', item: { kind: 'event', id: event } },
        context: '',
        target: 'nothing-here',
      },
    ]);
  });

  it('leaves out what is switched off, and reads the parts that are on', async () => {
    await place('One', 'Text.');
    const appendix = await place('Tables', 'Later [[come-back:aaaa1111]].', 'appendix');
    await execute(
      harness.pool,
      `INSERT INTO manuscript_part (manuscript_item_id, part, is_on, body_markdown)
       VALUES (?, 'vita', 1, 'Born [[re-edit:bbbb2222]].'), (?, 'dedication', 0, NULL)`,
      [manuscript, manuscript],
    );
    expect((await run()).marks.map(({ place: at, code }) => [at.title, at.item, code])).toEqual([
      ['Vita', null, 'bbbb2222'],
      ['Tables', { kind: 'essay', id: appendix }, 'aaaa1111'],
    ]);
    expect((await run()).emptyParts).not.toContain('Dedication');

    await execute(
      harness.pool,
      'UPDATE manuscript_section SET is_on = 0 WHERE content_item_id = ?',
      [appendix],
    );
    expect((await run()).marks.map(({ code }) => code)).toEqual(['bbbb2222']);
  });

  it('names what a cited source lacks, and citations without a page', async () => {
    await makeSource(harness.pool, 'Full Book', 'private');
    const thin = await makeSource(harness.pool, 'Thin Book', 'private');
    const page = await makeSource(harness.pool, 'A Page', 'private');
    await makeSource(harness.pool, 'Never Cited', 'private');
    const set = (id: number, csl: object) =>
      execute(
        harness.pool,
        'UPDATE source_detail SET csl_json = CAST(? AS JSON) WHERE content_item_id = ?',
        [JSON.stringify(csl), id],
      );
    await set(thin, {
      id: 'thin',
      type: 'chapter',
      title: 'Thin Book',
      author: [{ family: 'Popa' }],
    });
    await set(page, {
      id: 'page',
      type: 'webpage',
      title: 'A Page',
      URL: 'https://example.org',
      issued: { literal: 'n.d.' },
    });
    await place('One', 'A.[[cite:full-book]] B.[[cite:thin-book|4]] C.[[cite:a-page]]');

    const check = await run();
    expect(check.sources).toEqual([
      {
        id: thin,
        title: 'Thin Book',
        missing: ['title of the book', 'year', 'publisher', 'place of publication'],
      },
    ]);
    expect(check.withoutPage.map(({ target, context }) => [target, context])).toEqual([
      ['Full Book', 'A.'],
    ]);

    // A text with no printed number has no page to give.
    const { id } = (await run()).sources[0]!;
    expect(id).toBe(thin);
    await execute(
      harness.pool,
      `INSERT INTO source_text_page (source_item_id, position, label, body)
       SELECT id, 1, NULL, 'Unnumbered.' FROM content_item WHERE slug = 'full-book'`,
    );
    expect((await run()).withoutPage).toEqual([]);
  });

  it('compares each quotation with the text of the source it cites', async () => {
    const book = await makeSource(harness.pool, 'Read Book', 'private');
    await makeSource(harness.pool, 'Unread Book', 'private');
    await addPage(harness.pool, book, { label: '45', body: 'The order came “late” that year.' });
    await addPage(harness.pool, book, { label: '46', body: 'Nobody had asked for it.' });
    const id = await place(
      'One',
      [
        '“The order came ‘late’ that year.”[[cite:read-book|45]]',
        '“Nobody had asked for it.”[[cite:read-book|45]]',
        '“The order came early that year.”[[cite:read-book|45]]',
        '“Some words from elsewhere.”[[cite:unread-book|3]]',
        '“Some words from elsewhere.”[[cite:read-book|45]][[cite:unread-book|3]]',
      ].join('\n\n'),
    );

    const check = await run();
    expect([check.quotationsMatched, check.quotationsUnchecked]).toEqual([1, 2]);
    expect(check.quotations.map(({ passage, verdict }) => [passage, verdict])).toEqual([
      ['Nobody had asked for it.', { result: 'elsewhere', pages: '46' }],
      [
        'The order came early that year.',
        { result: 'differs', until: 'The order came', page: '45' },
      ],
    ]);

    const admin = await signIn(harness);
    const page = await getPage(harness, `/admin/manuscripts/${manuscript}/check`, admin);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('it is on page 46. Your footnote says 45.');
    expect(page.body).toContain(`/admin/essays/${id}/edit`);
  });

  it('is for the author alone', async () => {
    await place('One', 'Secret [[come-back:aaaa1111]].');
    const url = `/admin/manuscripts/${manuscript}/check`;
    const visitor = await getPage(harness, url, new Map());
    expect(visitor.statusCode).not.toBe(200);
    expect(visitor.body).not.toContain('Secret');
    const record = (await findManuscriptById(harness.pool, manuscript, viewer))!;
    await expect(runFinalCheck(harness.pool, ANONYMOUS, record)).rejects.toThrow(TypeError);
  });

  it('says so when nothing is open', async () => {
    await execute(
      harness.pool,
      `INSERT INTO manuscript_part (manuscript_item_id, part, is_on)
       VALUES ${[
         'copyright',
         'committee',
         'abstract',
         'dedication',
         'acknowledgments',
         'abbreviations',
         'translation_note',
         'vita',
       ]
         .map((part) => `(?, '${part}', 0)`)
         .join(', ')}`,
      Array.from({ length: 8 }, () => manuscript),
    );
    await place('One', 'Done.');
    expect((await run()).total).toBe(0);
    const admin = await signIn(harness);
    const page = await getPage(harness, `/admin/manuscripts/${manuscript}/check`, admin);
    expect(page.body).toContain('Nothing is open.');
  });
});
