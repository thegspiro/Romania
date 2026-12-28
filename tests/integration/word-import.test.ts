/**
 * Bringing in a Word document: upload, review, confirm.
 *
 * The draft is unpublished text, so what matters most is that nothing exists
 * until it is confirmed, that everything then created is private, and that a
 * confirmation either happens once and whole or not at all. The worker's half
 * is tested in worker/tests/test_word_import.py; here its proposal is written
 * by hand.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  cookieHeader,
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEssay, makeManuscript, makeSource } from './fixtures.js';
import { execute, queryOne, queryRows } from '../../src/db/pool.js';
import { listEssays } from '../../src/content/essays.js';
import { addSection, listManuscripts, listSections } from '../../src/content/manuscripts.js';
import { findSourceById } from '../../src/content/sources.js';
import { createFromImport, findImport } from '../../src/content/word-import.js';
import { listOpenMarks } from '../../src/content/writing-marks.js';
import { adminViewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-word-import-test-files';
const available = await databaseAvailable();

const QUOTE = '\uE0000\uE001';
const NOTE = '\uE0001\uE002[Add the budget here]\uE001';

const PROPOSAL = {
  documentWords: 40,
  images: 0,
  footnotes: 1,
  pieces: [
    {
      title: 'Chapter 1',
      place: 'chapter',
      role: 'body',
      body: '',
      words: 0,
      titleWords: 2,
      targetLow: 5000,
      targetHigh: 6000,
      slots: [],
    },
    {
      title: '1.1 Opening',
      place: 'section',
      role: 'body',
      body: `He said “an invented line”${QUOTE}. ${NOTE} More.^[A note.]`,
      words: 20,
      titleWords: 2,
      targetLow: null,
      targetHigh: null,
      slots: [
        { kind: 'quote', text: '“an invented line”', ticked: true },
        { kind: 'note', text: 'Add the budget here', ticked: true },
      ],
    },
    {
      title: 'Appendix A',
      place: 'chapter',
      role: 'appendix',
      body: 'Dates.',
      words: 1,
      titleWords: 2,
      slots: [],
    },
    {
      title: 'Source Guide',
      place: 'outside',
      role: 'body',
      body: 'Where to look.',
      words: 3,
      titleWords: 2,
      slots: [],
    },
  ],
};

describe.skipIf(!available)('word import', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let viewer: ReturnType<typeof adminViewer>;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
    viewer = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
  });

  async function upload(
    url: string,
    csrf: string | null,
    filename: string,
    contents: Buffer,
    jar = admin,
  ): Promise<{ statusCode: number; body: string; location: string | undefined }> {
    const boundary = 'x-test-boundary';
    const field =
      csrf === null
        ? ''
        : `--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n`;
    const response = await harness.app.inject({
      method: 'POST',
      url,
      headers: {
        cookie: cookieHeader(jar),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([
        Buffer.from(
          `${field}--${boundary}\r\nContent-Disposition: form-data; name="file"; ` +
            `filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
        contents,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    return {
      statusCode: response.statusCode,
      body: response.body,
      location: response.headers.location,
    };
  }

  async function ready(proposal: unknown = PROPOSAL): Promise<number> {
    const result = await execute(
      harness.pool,
      `INSERT INTO word_import (original_filename, state, proposal)
       VALUES ('Sample Draft.docx', 'ready', CAST(? AS JSON))`,
      [JSON.stringify(proposal)],
    );
    return result.insertId;
  }

  const essays = async () => (await listEssays(harness.pool, viewer, {})).items;

  /** The review form as a browser would send it back untouched. */
  function untouched(csrf: string, changes: Record<string, string> = {}): Record<string, string> {
    const fields: Record<string, string> = {
      _csrf: csrf,
      destination: 'new',
      manuscriptTitle: '',
      then: 'create',
    };
    PROPOSAL.pieces.forEach((piece, index) => {
      fields[`title-${index}`] = piece.title;
      fields[`place-${index}`] = piece.place;
      fields[`order-${index}`] = String((index + 1) * 10);
      piece.slots.forEach((slot, at) => {
        if (slot.ticked) fields[`slot-${index}-${at}`] = '1';
      });
    });
    return { ...fields, ...changes };
  }

  it('does not read a file from anybody but the author', async () => {
    const page = await getPage(harness, '/login', new Map());
    for (const csrf of [null, page.csrf]) {
      const refused = await upload('/login', csrf, 'a.docx', Buffer.alloc(1024), new Map());
      expect(refused.statusCode).toBe(403);
    }
  });

  it('takes an upload and queues it for the worker', async () => {
    const { csrf } = await getPage(harness, '/admin/imports', admin);
    const contents = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(70_000, 7)]);
    const sent = await upload('/admin/imports', csrf, 'Sample Draft.docx', contents);
    expect(sent.statusCode).toBe(302);

    const row = await queryOne<RowDataPacket & { id: number; document: Buffer; state: string }>(
      harness.pool,
      'SELECT id, document, state FROM word_import',
    );
    expect(row!.state).toBe('pending');
    expect(row!.document.equals(contents)).toBe(true);
    const job = await queryOne<RowDataPacket & { payload: unknown }>(
      harness.pool,
      `SELECT payload FROM job WHERE kind = 'word.import' ORDER BY id DESC LIMIT 1`,
    );
    expect(JSON.stringify(job!.payload)).toContain(String(row!.id));

    const page = await harness.app.inject({
      method: 'GET',
      url: sent.location!,
      headers: { cookie: cookieHeader(admin) },
    });
    expect(page.headers.refresh).toBe('4');
    expect(page.body).toContain('being read');
  });

  it('refuses an upload without the form’s token, or from a visitor, or of another kind', async () => {
    const { csrf } = await getPage(harness, '/admin/imports', admin);
    const zip = Buffer.from('PK\u0003\u0004rest');
    expect((await upload('/admin/imports', null, 'a.docx', zip)).statusCode).toBe(403);
    expect((await upload('/admin/imports', 'wrong', 'a.docx', zip)).statusCode).toBe(403);
    expect((await upload('/admin/imports', csrf, 'a.docx', zip, new Map())).statusCode).not.toBe(
      200,
    );
    const other = await upload('/admin/imports', csrf, 'a.doc', Buffer.from('old format'));
    expect(other.statusCode).toBe(400);
    expect(other.body).toContain('Choose a .docx file.');
    expect(await queryRows(harness.pool, 'SELECT id FROM word_import', [])).toEqual([]);
  });

  it('lets the same kind of form attach a file to a source', async () => {
    // Every upload form was refused before the token was read from the stream.
    const id = await makeSource(harness.pool, 'A Scanned Article', 'private');
    const { csrf } = await getPage(harness, `/admin/sources/${id}/edit`, admin);
    const sent = await upload(
      `/admin/sources/${id}/file`,
      csrf,
      'scan.pdf',
      Buffer.from('%PDF-1.7\n%invented\n'),
    );
    expect(sent.statusCode).toBe(302);
    expect((await findSourceById(harness.pool, id, viewer))!.originalFilename).toBe('scan.pdf');
  });

  it('creates nothing until it is confirmed, and shows a visitor nothing at all', async () => {
    const id = await ready();
    const { body } = await getPage(harness, `/admin/imports/${id}`, admin);
    expect(body).toContain('1.1 Opening');
    expect(body).toContain('Add the budget here');
    expect(body).not.toMatch(/[\uE000-\uF8FF]/);
    expect(await essays()).toEqual([]);

    const visitor = await getPage(harness, `/admin/imports/${id}`, new Map());
    expect(visitor.statusCode).not.toBe(200);
    expect(visitor.body).not.toContain('Opening');
  });

  it('creates private pieces in outline order, with their marks, notes and lengths', async () => {
    const id = await ready();
    const { csrf } = await getPage(harness, `/admin/imports/${id}`, admin);
    const done = await postForm(harness, `/admin/imports/${id}`, admin, untouched(csrf));

    const [manuscript] = await listManuscripts(harness.pool, viewer);
    expect(manuscript).toMatchObject({ title: 'Sample Draft', visibility: 'private' });
    expect(done.location).toContain(`/admin/manuscripts/${manuscript!.id}/outline`);

    const sections = await listSections(harness.pool, manuscript!.id, viewer);
    expect(sections.map(({ title, depth, role }) => [title, depth, role])).toEqual([
      ['Chapter 1', 0, 'body'],
      ['1.1 Opening', 1, 'body'],
      ['Appendix A', 0, 'appendix'],
    ]);
    expect(sections[0]!.wordTarget).toEqual({ low: 5000, high: 6000 });
    expect(sections[1]!.wordTarget).toBeNull();

    const created = await essays();
    expect(created).toHaveLength(4);
    expect(created.every((essay) => essay.visibility === 'private')).toBe(true);
    const opening = created.find((essay) => essay.title === '1.1 Opening')!;
    expect(opening.bodyMarkdown).toMatch(
      /^He said “an invented line” \[\[source-needed:\w{8}\]\]\. \[\[come-back:\w{8}\]\] More\.\^\[A note\.\]$/,
    );
    const marks = await listOpenMarks(harness.pool, viewer);
    expect(marks.map(({ kind, note }) => [kind, note])).toEqual([
      ['source-needed', null],
      ['come-back', 'Add the budget here'],
    ]);

    // The draft is not left behind in the import.
    const used = await findImport(harness.pool, id);
    expect(used).toMatchObject({ state: 'imported', pieceCount: 4, proposal: null });
    expect((await getPage(harness, `/admin/imports/${id}`, admin)).body).toContain(
      '4 pieces created',
    );
  });

  it('follows every change made on the review page', async () => {
    const id = await ready();
    const { csrf } = await getPage(harness, `/admin/imports/${id}`, admin);
    const fields = untouched(csrf, {
      'title-0': 'The Beginning',
      'place-2': 'join',
      'order-2': '15',
      'place-3': 'skip',
      destination: 'none',
    });
    delete fields['slot-1-0'];
    delete fields['slot-1-1'];
    const done = await postForm(harness, `/admin/imports/${id}`, admin, fields);
    expect(done.location).toContain('/admin/essays');

    const created = await essays();
    expect(created.map((essay) => essay.title).sort()).toEqual(['1.1 Opening', 'The Beginning']);
    expect(created.find((essay) => essay.title === 'The Beginning')!.bodyMarkdown).toBe(
      '## Appendix A\n\nDates.',
    );
    // Unticked, the text is exactly what the document said.
    expect(created.find((essay) => essay.title === '1.1 Opening')!.bodyMarkdown).toBe(
      'He said “an invented line”. [Add the budget here] More.^[A note.]',
    );
    expect(await listManuscripts(harness.pool, viewer)).toEqual([]);
  });

  it('keeps choices saved for later, and those behind a refusal', async () => {
    const id = await ready();
    const { csrf } = await getPage(harness, `/admin/imports/${id}`, admin);
    const fields = untouched(csrf, { then: 'save', 'title-1': 'Renamed' });
    delete fields['slot-1-1'];
    await postForm(harness, `/admin/imports/${id}`, admin, fields);
    expect(await essays()).toEqual([]);
    const saved = (await findImport(harness.pool, id))!.choices.pieces[1]!;
    expect(saved).toMatchObject({ title: 'Renamed', ticked: [0] });

    const skipped = Object.fromEntries(
      PROPOSAL.pieces.map((_, index) => [`place-${index}`, 'skip']),
    );
    const refused = await postForm(
      harness,
      `/admin/imports/${id}`,
      admin,
      untouched(csrf, skipped),
    );
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain('nothing to create');
    expect((await findImport(harness.pool, id))!.choices.pieces[0]!.place).toBe('skip');
  });

  it('adds to an existing manuscript after what is there, and only to a real one', async () => {
    const manuscript = await makeManuscript(harness.pool, 'The Dissertation', 'private');
    const first = await makeEssay(harness.pool, 'Already here', 'private', 'Text.');
    await addSection(harness.pool, manuscript, first.id);
    const id = await ready();
    const choices = (await findImport(harness.pool, id))!.choices;

    const wrong = await createFromImport(harness.pool, id, {
      ...choices,
      destination: String(first.id),
    });
    expect(wrong).toEqual({ ok: false, reason: 'unknown_manuscript' });
    expect(await essays()).toHaveLength(1);

    const right = { ...choices, destination: String(manuscript) };
    expect(await createFromImport(harness.pool, id, right)).toMatchObject({ ok: true, created: 4 });
    const titles = (await listSections(harness.pool, manuscript, viewer)).map(({ title }) => title);
    expect(titles).toEqual(['Already here', 'Chapter 1', '1.1 Opening', 'Appendix A']);
  });

  it('is used once, however often the button is pressed', async () => {
    const id = await ready();
    const choices = (await findImport(harness.pool, id))!.choices;
    const outcomes = await Promise.all(
      [1, 2, 3].map(() => createFromImport(harness.pool, id, choices)),
    );
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(await essays()).toHaveLength(4);
  });

  it('creates all of it or none', async () => {
    const broken = structuredClone(PROPOSAL);
    broken.pieces[2]!.title = 'x'.repeat(600);
    const id = await ready(broken);
    const choices = (await findImport(harness.pool, id))!.choices;
    await expect(createFromImport(harness.pool, id, choices)).rejects.toThrow();
    expect(await essays()).toEqual([]);
    expect(await listManuscripts(harness.pool, viewer)).toEqual([]);
    expect((await findImport(harness.pool, id))!.state).toBe('ready');
  });

  it('can be thrown away', async () => {
    const id = await ready();
    const { csrf } = await getPage(harness, `/admin/imports/${id}`, admin);
    await postForm(harness, `/admin/imports/${id}/discard`, admin, { _csrf: csrf });
    expect(await findImport(harness.pool, id)).toBeNull();
    expect((await getPage(harness, `/admin/imports/${id}`, admin)).statusCode).toBe(404);
  });
});
