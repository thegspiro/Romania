/**
 * Marks on unfinished places, end to end.
 *
 * A mark says what the author has not finished and its note may say why, so
 * the property that matters is that neither reaches anybody else by any road:
 * the page, a reviewer's link, a listing on another page, search, the public
 * export or a compiled document. The one deliberate exception is the words
 * "[source needed]", which everybody must see.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { saveClaim } from '../../src/content/claims.js';
import { makeArtifact, makeEntity, makeEssay, makeManuscript, makeSource } from './fixtures.js';
import { execute, queryRows } from '../../src/db/pool.js';
import { findBuild, publishBuild, requestBuild } from '../../src/content/builds.js';
import { deleteEssay, findEssayById, updateEssay } from '../../src/content/essays.js';
import { exportCorpus } from '../../src/content/export.js';
import {
  addSection,
  assembleDocument,
  findManuscriptById,
  type ManuscriptRecord,
} from '../../src/content/manuscripts.js';
import { reprojectAll } from '../../src/content/mentions.js';
import { searchCorpus } from '../../src/content/search.js';
import { issueShare } from '../../src/content/sharing.js';
import { findMarkNotes, listOpenMarks, saveMarkNote } from '../../src/content/writing-marks.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-writing-marks-test-files';
const available = await databaseAvailable();

const BODY =
  'A claim [[source-needed:need1234]]. Then [[person:ana-test|Ana]] left ' +
  '[[come-back:back1234]]. A rough line [[re-edit:edit1234]]. [[my-claim:clam1234]]';
const TRACES =
  /source-needed|come-back|re-edit|need1234|back1234|edit1234|my-claim|clam1234|Ask the archivist|What I argue/;

describe.skipIf(!available)('writing marks', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let viewer: ReturnType<typeof adminViewer>;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
    viewer = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness?.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
  });

  async function publicEssay(): Promise<number> {
    await makeEntity(harness.pool, 'person', 'Ana Test', 'public');
    const { id } = await makeEssay(harness.pool, 'Marked Chapter', 'public', BODY);
    await saveMarkNote(harness.pool, id, 'back1234', 'Ask the archivist about this.');
    await saveClaim(harness.pool, 'clam1234', 'What I argue', 'What I argue, privately');
    return id;
  }

  async function save(id: number, bodyMarkdown: string): Promise<void> {
    const essay = await findEssayById(harness.pool, id, viewer);
    await updateEssay(harness.pool, id, {
      title: essay!.title,
      titleOriginal: '',
      language: '',
      summary: '',
      visibility: essay!.visibility,
      noindex: false,
      status: 'draft',
      bodyMarkdown,
    });
  }

  it('shows a visitor the missing source and nothing else', async () => {
    await publicEssay();
    for (const url of ['/essays/marked-chapter', '/people/ana-test', '/essays']) {
      const { body, statusCode } = await getPage(harness, url, new Map());
      expect(statusCode).toBe(200);
      expect(body).not.toMatch(TRACES);
    }
    const { body } = await getPage(harness, '/essays/marked-chapter', new Map());
    expect(body).toContain('A claim [source needed].');
    expect(body).toContain('</a> left. A rough line.');
  });

  it('shows a reviewer the same', async () => {
    const { id } = await makeEssay(harness.pool, 'Private Chapter', 'private', BODY);
    const share = await issueShare(harness.pool, {
      essayId: id,
      label: '',
      expiresInDays: 7,
    });
    const { body, statusCode } = await getPage(harness, `/review/${share.token}`, new Map());
    expect(statusCode).toBe(200);
    expect(body).toContain('[source needed]');
    expect(body).not.toMatch(TRACES);
  });

  it('cannot be found by a visitor, in a snippet or by its code', async () => {
    await publicEssay();
    await makeArtifact(harness.pool, 'Order', 'public', {
      transcription: 'A line [[come-back:arti1234]] here.',
    });

    for (const query of [
      'my-claim',
      'clam1234',
      'What I argue',
      'come-back',
      're-edit',
      'back1234',
      'arti1234',
    ]) {
      expect((await searchCorpus(harness.pool, ANONYMOUS, query)).total).toBe(0);
      for (const listing of ['/essays', '/artifacts']) {
        const { body } = await getPage(harness, `${listing}?q=${query}`, new Map());
        expect(body).not.toMatch(/Marked Chapter|>Order</);
      }
    }
    const found = await searchCorpus(harness.pool, ANONYMOUS, 'rough');
    expect(found.total).toBe(1);
    expect(JSON.stringify(found.hits)).not.toMatch(TRACES);
    // The author can still look for their own.
    expect((await searchCorpus(harness.pool, viewer, 'come-back')).total).toBe(2);
  });

  it('is listed for the author in order, and follows the text at every save', async () => {
    const id = await publicEssay();
    expect(
      (await listOpenMarks(harness.pool, viewer)).map(({ kind, code }) => [kind, code]),
    ).toEqual([
      ['source-needed', 'need1234'],
      ['come-back', 'back1234'],
      ['re-edit', 'edit1234'],
    ]);

    const { body } = await getPage(harness, '/admin/to-finish', admin);
    expect(body).toContain('Ask the archivist about this.');
    expect(body).toContain(`/admin/essays/${id}/edit#mark-back1234`);
    const narrowed = await getPage(harness, '/admin/to-finish?kind=re-edit', admin);
    expect(narrowed.body).toContain('edit1234');
    expect(narrowed.body).not.toContain('back1234');

    await save(id, 'Finished. [[re-edit:edit1234]]');
    expect((await listOpenMarks(harness.pool, viewer)).map(({ code }) => code)).toEqual([
      'edit1234',
    ]);

    await execute(harness.pool, 'DELETE FROM writing_mark', []);
    await reprojectAll(harness.pool);
    expect(await listOpenMarks(harness.pool, viewer)).toHaveLength(1);
  });

  it('keeps a note with its passage when the passage moves to another chapter', async () => {
    const from = await publicEssay();
    const to = (await makeEssay(harness.pool, 'Other Chapter', 'private', 'Empty.')).id;
    await save(from, 'Moved away.');
    await save(to, 'Here now [[come-back:back1234]].');
    expect(await deleteEssay(harness.pool, from)).toBe('deleted');

    const [mark] = await listOpenMarks(harness.pool, viewer);
    expect(mark).toMatchObject({ itemId: to, note: 'Ask the archivist about this.' });
  });

  it('keeps a shared note while any chapter still holds the mark', async () => {
    const from = await publicEssay();
    const copy = (await makeEssay(harness.pool, 'Copy', 'private', 'Empty.')).id;
    await save(copy, 'Copied [[come-back:back1234]].');
    expect(await deleteEssay(harness.pool, copy)).toBe('deleted');
    expect(await findMarkNotes(harness.pool, ['back1234'])).toEqual({
      back1234: 'Ask the archivist about this.',
    });
    expect(await deleteEssay(harness.pool, from)).toBe('deleted');
    expect(await findMarkNotes(harness.pool, ['back1234'])).toEqual({});
  });

  it('leaves a note with the chapter saved last when everything is rebuilt', async () => {
    const from = await publicEssay();
    const copy = (await makeEssay(harness.pool, 'Copy', 'private', 'Empty.')).id;
    await save(copy, 'Copied [[come-back:back1234]].');
    await save(copy, 'Cut for now.');
    await reprojectAll(harness.pool);
    expect(await deleteEssay(harness.pool, from)).toBe('deleted');

    // The mark is in an earlier version of the copy, and restoring that
    // version has to bring its note back.
    expect(await findMarkNotes(harness.pool, ['back1234'])).toEqual({
      back1234: 'Ask the archivist about this.',
    });
  });

  it('saves a note only for the author, and refuses what it cannot keep', async () => {
    const id = await publicEssay();
    const url = `/admin/essays/${id}/marks/need1234`;
    const { csrf } = await getPage(harness, `/admin/essays/${id}/edit`, admin);

    expect((await postForm(harness, url, admin, { note: 'x' })).statusCode).toBe(403);
    expect(
      (await postForm(harness, url, new Map(), { _csrf: csrf, note: 'x' })).statusCode,
    ).not.toBe(200);
    expect(await findMarkNotes(harness.pool, ['need1234'])).toEqual({});

    expect((await postForm(harness, url, admin, { _csrf: csrf, note: ' Box 4 ' })).statusCode).toBe(
      200,
    );
    expect(await findMarkNotes(harness.pool, ['need1234'])).toEqual({ need1234: 'Box 4' });
    const long = await postForm(harness, url, admin, { _csrf: csrf, note: 'x'.repeat(2001) });
    expect(long.statusCode).toBe(400);
    await postForm(harness, url, admin, { _csrf: csrf, note: '' });
    expect(await findMarkNotes(harness.pool, ['need1234'])).toEqual({});

    const preview = await postForm(harness, '/admin/essays/preview', admin, {
      _csrf: csrf,
      bodyMarkdown: 'Pasted [[come-back:back1234]]',
    });
    expect((JSON.parse(preview.body) as { markNotes: unknown }).markNotes).toEqual({
      back1234: 'Ask the archivist about this.',
    });
  });

  it('goes into a private export whole, and into a public one as the page shows it', async () => {
    await publicEssay();
    await makeArtifact(harness.pool, 'Order', 'public', {
      transcription: 'A line [[come-back:back1234]] here.',
    });
    await makeEntity(harness.pool, 'person', 'Bio Test', 'public', {
      biography: 'Born [[come-back:back1234]] there.',
    });

    const everything = async (directory: string): Promise<string> => {
      const files = await readdir(directory, { recursive: true, withFileTypes: true });
      const texts = await Promise.all(
        files
          .filter((file) => file.isFile())
          .map((file) => readFile(join(file.parentPath, file.name), 'utf8')),
      );
      return texts.join('\n');
    };

    const directory = await mkdtemp(join(tmpdir(), 'marks-export-'));
    try {
      await exportCorpus(harness.pool, ANONYMOUS, join(directory, 'public'));
      const shown = await everything(join(directory, 'public'));
      expect(shown).not.toMatch(TRACES);
      expect(shown).toContain('source needed');

      await exportCorpus(harness.pool, viewer, join(directory, 'private'));
      const kept = await everything(join(directory, 'private'));
      expect(kept).toContain('[[come-back:back1234]]');
      expect(kept).toContain('Ask the archivist about this.');
      expect(kept).toContain('What I argue, privately');

      // Finished, so in no text any more. The note is still the author's.
      await execute(harness.pool, 'DELETE FROM writing_mark', []);
      await exportCorpus(harness.pool, viewer, join(directory, 'finished'));
      expect(await everything(join(directory, 'finished'))).toContain(
        'Ask the archivist about this.',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  describe('in a compiled document', () => {
    async function compiled(body: string, abstractMarkdown = ''): Promise<ManuscriptRecord> {
      await makeEntity(harness.pool, 'person', 'Ana Test', 'public');
      const manuscript = await makeManuscript(harness.pool, 'A Dissertation', 'public', {
        abstractMarkdown,
      });
      const { id } = await makeEssay(harness.pool, 'Marked Chapter', 'public', body);
      await addSection(harness.pool, manuscript, id, { depth: 0, role: 'body' });
      return (await findManuscriptById(harness.pool, manuscript, viewer))!;
    }

    async function finishedBuild(manuscript: ManuscriptRecord): Promise<number> {
      const { buildId } = await requestBuild(
        harness.pool,
        harness.config,
        harness.storage,
        manuscript,
        { format: 'docx', audience: 'public', requestedBy: harness.userId },
      );
      const sha = 'b'.repeat(64);
      await execute(
        harness.pool,
        `INSERT INTO file_object (sha256, byte_size, mime_type, original_filename, storage_key)
         VALUES (?, 1, 'application/octet-stream', 'a.docx', ?)`,
        [sha, `bb/bb/${sha}/original`],
      );
      await execute(
        harness.pool,
        `UPDATE manuscript_build SET state = 'succeeded',
                file_object_id = (SELECT id FROM file_object WHERE sha256 = ?) WHERE id = ?`,
        [sha, buildId],
      );
      return buildId;
    }

    it('prints the missing source and no private mark, for either audience', async () => {
      const manuscript = await compiled(`A cited line.[[come-back:back1234]] ${BODY}`);
      for (const audience of [ANONYMOUS, viewer]) {
        const document = await assembleDocument(harness.pool, manuscript, audience);
        expect(document.markdown).toContain('A claim \\[source needed\\].');
        expect(document.markdown).not.toMatch(TRACES);
        expect(document.sourceNeededCount).toBe(1);
      }
    });

    it('is refused as a public download until it is compiled without one', async () => {
      const manuscript = await compiled('A claim [[source-needed:need1234]].');
      const build = await finishedBuild(manuscript);
      expect((await findBuild(harness.pool, build))!.sourceNeededCount).toBe(1);
      expect(await publishBuild(harness.pool, build, harness.userId)).toEqual({
        ok: false,
        reason: 'source_needed',
      });

      const outline = await getPage(harness, `/admin/manuscripts/${manuscript.id}/outline`, admin);
      expect(outline.body).toContain('1 source needed');
      const refused = await postForm(
        harness,
        `/admin/manuscripts/${manuscript.id}/builds/${build}/publish`,
        admin,
        { _csrf: outline.csrf },
      );
      const told = await getPage(harness, refused.location!, admin);
      expect(told.body).toContain('This build prints “[source needed]”');
    });

    it('counts one in the abstract, and lets the other marks through', async () => {
      const marked = await compiled('Text.', 'An abstract [[source-needed:need1234]].');
      expect((await assembleDocument(harness.pool, marked, ANONYMOUS)).sourceNeededCount).toBe(1);

      await truncateContent(harness.pool);
      const open = await compiled('Text [[come-back:back1234]].');
      const build = await finishedBuild(open);
      expect(await publishBuild(harness.pool, build, harness.userId)).toEqual({ ok: true });
    });
  });

  it('gives a source its number where the mark was, in the list of what is cited', async () => {
    const source = await makeSource(harness.pool, 'A Book', 'public');
    const id = await publicEssay();
    await save(id, 'A claim.[[cite:a-book|4]]');
    const rows = await queryRows<RowDataPacket & { source_item_id: number }>(
      harness.pool,
      'SELECT source_item_id FROM citation',
      [],
    );
    expect(rows.map((row) => Number(row.source_item_id))).toEqual([source]);
    expect(await listOpenMarks(harness.pool, viewer)).toEqual([]);
  });
});
