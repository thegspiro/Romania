/**
 * Working on an outline, and naming versions, against a real database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  databaseAvailable,
  getPage,
  postForm,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEssay, makeManuscript } from './fixtures.js';
import { updateEssay } from '../../src/content/essays.js';
import { listSections, type SectionRole } from '../../src/content/manuscripts.js';
import {
  addPiece,
  describeOutline,
  listUnplaced,
  removePiece,
  stepBranch,
} from '../../src/content/outline.js';
import {
  listRevisionNames,
  nameRevision,
  nameWholeManuscript,
} from '../../src/content/revision-names.js';
import { ANONYMOUS, adminViewer, type Visibility } from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('the working outline', () => {
  let harness: Harness;
  let admin: Map<string, string>;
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
    admin = await signIn(harness);
    manuscript = await makeManuscript(harness.pool, 'Dissertation', 'public');
  });

  async function place(
    title: string,
    depth: number,
    body = 'One two three.',
    visibility: Visibility = 'private',
    role: SectionRole = 'body',
  ): Promise<{ item: number; section: number }> {
    const { id } = await makeEssay(harness.pool, title, visibility, body);
    const outcome = await addPiece(harness.pool, manuscript, id, { before: null, depth, role });
    return { item: id, section: outcome.ok ? outcome.sectionId : 0 };
  }

  const shape = async (): Promise<string[]> =>
    (await listSections(harness.pool, manuscript, viewer)).map(
      (section) => `${section.position}:${section.depth}:${section.title}`,
    );

  const save = (id: number, title: string, bodyMarkdown: string) =>
    updateEssay(harness.pool, id, {
      title,
      titleOriginal: '',
      language: '',
      summary: '',
      bodyMarkdown,
      status: 'draft',
      visibility: 'private',
      noindex: false,
    });

  it('moves a chapter with its sections, by arrow and by dragging', async () => {
    const one = await place('One', 0);
    const sub = await place('One a', 1);
    const two = await place('Two', 0);
    await place('Two a', 1);

    const { csrf: _csrf } = await getPage(
      harness,
      `/admin/manuscripts/${manuscript}/outline`,
      admin,
    );
    const move = (section: number, fields: Record<string, string>) =>
      postForm(harness, `/admin/manuscripts/${manuscript}/sections/${section}/move`, admin, {
        _csrf,
        ...fields,
      });

    const moved = await move(one.section, { direction: 'down' });
    expect(moved.location).toBe(
      `/admin/manuscripts/${manuscript}/outline?msg=section_moved#piece-${one.section}`,
    );
    expect(await shape()).toEqual(['0:0:Two', '1:1:Two a', '2:0:One', '3:1:One a']);

    await move(one.section, { before: String(two.section), depth: '0' });
    expect(await shape()).toEqual(['0:0:One', '1:1:One a', '2:0:Two', '3:1:Two a']);

    expect((await move(one.section, { direction: 'up' })).location).toContain('section_not_moved');
    expect((await move(999_999, { direction: 'up' })).statusCode).toBe(404);

    // Another manuscript's section is not one of ours.
    const other = await makeManuscript(harness.pool, 'Other', 'private');
    expect(await stepBranch(harness.pool, other, sub.section, 'out')).toBe('unknown_section');
  });

  it('adds a piece where it is dropped, and lists what is not placed', async () => {
    const one = await place('One', 0);
    const { id } = await makeEssay(harness.pool, 'Loose', 'private', 'x');
    const elsewhere = await makeEssay(harness.pool, 'A piece used elsewhere', 'private', 'x');
    const other = await makeManuscript(harness.pool, 'Other', 'private');
    await addPiece(harness.pool, other, elsewhere.id, { before: null, depth: 0, role: 'body' });

    expect(
      (await listUnplaced(harness.pool, viewer, manuscript)).map((p) => [p.title, p.isElsewhere]),
    ).toEqual([
      ['Loose', false],
      ['A piece used elsewhere', true],
    ]);
    expect(await listUnplaced(harness.pool, ANONYMOUS, manuscript)).toEqual([]);

    await addPiece(harness.pool, manuscript, id, { before: one.section, depth: 3, role: 'body' });
    expect(await shape()).toEqual(['0:0:Loose', '1:0:One']);
    // The place it was dropped in front of has gone: it goes to the end.
    await addPiece(harness.pool, manuscript, elsewhere.id, {
      before: 999_999,
      depth: 1,
      role: 'body',
    });
    expect((await shape())[2]).toBe('2:0:A piece used elsewhere');
  });

  it('keeps the sections of a chapter that is taken out, one level up', async () => {
    await place('One', 0);
    const two = await place('Two', 0);
    await place('Two a', 1);
    await place('Two a i', 2);
    await place('Three', 0);
    expect(await removePiece(harness.pool, manuscript, two.section)).toBe(true);
    expect(await shape()).toEqual(['0:0:One', '1:0:Two a', '2:1:Two a i', '3:0:Three']);
    expect(await removePiece(harness.pool, manuscript, two.section)).toBe(false);
  });

  it('shows status, words with the sections counted in, targets and open marks', async () => {
    const one = await place('One', 0, 'Two words [[come-back:aaaa1111]]');
    await place('One a', 1, 'One two three four.');
    const url = `/admin/manuscripts/${manuscript}`;
    const { csrf: _csrf } = await getPage(harness, `${url}/outline`, admin);
    const change = (fields: Record<string, string>) =>
      postForm(harness, `${url}/sections/${one.section}`, admin, {
        _csrf,
        role: 'body',
        titleOverride: '',
        ...fields,
      });
    const target = async () =>
      (await listSections(harness.pool, manuscript, viewer))[0]!.wordTarget;

    await change({ targetLow: '6000', targetHigh: '5000' });
    expect(await target()).toEqual({ low: 5000, high: 6000 });
    await change({ targetLow: '', targetHigh: '3' });
    expect(await target()).toEqual({ low: 3, high: 3 });

    const sections = await listSections(harness.pool, manuscript, viewer);
    const [first, second] = await describeOutline(harness.pool, viewer, sections);
    expect(first).toMatchObject({ status: 'draft', marks: 1, hasSections: true });
    expect(first!.totalWords).toBe(first!.wordCount + second!.wordCount);
    expect(second).toMatchObject({ marks: 0, hasSections: false });

    const page = await getPage(harness, `${url}/outline`, admin);
    expect(page.body).toContain('1 open mark');
    expect(page.body).toMatch(/of 3\s+words, \d+ over/);

    await change({ targetLow: '0', targetHigh: 'x' });
    expect(await target()).toBeNull();
  });

  it('shows a visitor none of it', async () => {
    const one = await place('One', 0, 'Text [[come-back:aaaa1111]] here.', 'public');
    await nameRevision(harness.pool, one.item, 1, 'Sent to committee');
    await place('Hidden', 1);
    for (const url of ['/manuscripts/dissertation', '/essays/one']) {
      const { body, statusCode } = await getPage(harness, url, new Map());
      expect(statusCode).toBe(200);
      for (const word of ['Draft', 'open mark', 'Sent to committee', 'Hidden']) {
        expect(body, `${url}: ${word}`).not.toContain(word);
      }
    }
    const outline = await getPage(harness, `/admin/manuscripts/${manuscript}/outline`, new Map());
    expect(outline.statusCode).not.toBe(200);
    const listed = await listSections(harness.pool, manuscript, ANONYMOUS);
    expect((await describeOutline(harness.pool, ANONYMOUS, listed))[0]).toMatchObject({
      status: null,
      marks: 0,
    });
  });

  describe('names for versions', () => {
    it('gives every piece of a manuscript the name, on its last saved version', async () => {
      const one = await place('One', 0);
      const two = await place('Two', 0);
      const { id: outside } = await makeEssay(harness.pool, 'Outside', 'private', 'x');
      await save(one.item, 'One', 'Second version.');

      expect(await nameWholeManuscript(harness.pool, manuscript, '  Sent to\n committee ')).toBe(2);
      await save(one.item, 'One', 'Third version.');
      await nameWholeManuscript(harness.pool, manuscript, 'After defence');

      expect([...(await listRevisionNames(harness.pool, one.item))]).toEqual([
        [2, ['Sent to committee']],
        [3, ['After defence']],
      ]);
      // Unchanged in between, so the same version was both.
      expect([...(await listRevisionNames(harness.pool, two.item))]).toEqual([
        [1, ['Sent to committee', 'After defence']],
      ]);
      expect((await listRevisionNames(harness.pool, outside)).size).toBe(0);
      expect(await nameWholeManuscript(harness.pool, manuscript, '  ')).toBe(0);
    });

    it('names and unnames one version, and leaves the version alone', async () => {
      const { item } = await place('One', 0);
      const url = `/admin/essays/${item}/revisions`;
      const { csrf: _csrf } = await getPage(harness, `${url}/1`, admin);
      const post = (path: string, fields: Record<string, string>) =>
        postForm(harness, `${url}/${path}/name`, admin, { _csrf, ...fields });

      expect((await post('1', { name: 'First <draft>' })).location).toContain('version_named');
      await post('1', { name: 'First <draft>' });
      expect((await getPage(harness, url, admin)).body).toContain('First &lt;draft&gt;');
      expect((await post('1', { name: ' ' })).location).toContain('version_name_missing');
      expect((await post('7', { name: 'No' })).statusCode).toBe(404);

      await post('1', { remove: 'First <draft>' });
      expect((await listRevisionNames(harness.pool, item)).size).toBe(0);
      expect((await getPage(harness, `${url}/1`, admin)).statusCode).toBe(200);
    });
  });
});
