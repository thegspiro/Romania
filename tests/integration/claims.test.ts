/**
 * Claims, where they are made, and which sources stand on each side.
 *
 * That no trace of one reaches a reader is in `writing-marks.test.ts`, whose
 * text carries a claim down every road out. This is about the record itself.
 */
import { rm } from 'node:fs/promises';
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
import { makeEssay, makeManuscript, makeSource } from './fixtures.js';
import {
  deleteClaim,
  findClaim,
  listClaims,
  listStandsOf,
  matchesFilter,
  saveClaim,
  setClaimSource,
  startClaim,
  wordingFrom,
  type ClaimPosition,
} from '../../src/content/claims.js';
import { findEssayById, updateEssay } from '../../src/content/essays.js';
import { addSection } from '../../src/content/manuscripts.js';
import { loadSectionMaterial } from '../../src/content/section-material.js';
import { deleteSource } from '../../src/content/sources.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-claims-test-files';
const available = await databaseAvailable();

describe.skipIf(!available)('claims', () => {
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

  const stand = (code: string, source: number, position: ClaimPosition): Promise<boolean> =>
    setClaimSource(harness.pool, code, source, { position, pages: '45', note: 'Says so.' });

  it('words a new claim from the selection, or from the sentence before it', () => {
    expect(wordingFrom('Before. The embassy knew.')).toBe('The embassy knew.');
    expect(wordingFrom('x', 'One.^[A note. In it.] Two.[[cite:a|3]]')).toBe('One. Two.');
    expect(wordingFrom('It knew.^[See also this. And that.]')).toBe('It knew.');
    expect(wordingFrom('   ')).toBe('Not worded yet');
  });

  it('is recorded from the text when the editor could not', async () => {
    await makeEssay(harness.pool, 'Chapter', 'private', 'So. They knew early. [[my-claim:aa]]');
    expect(await findClaim(harness.pool, viewer, 'aa')).toMatchObject({
      wording: 'They knew early.',
      places: [{ title: 'Chapter', context: 'So. They knew early.' }],
      sources: [],
      toDo: 'sources',
    });
  });

  it('keeps its own wording when the sentence is rewritten, moved or deleted', async () => {
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'Old. [[my-claim:aa]]');
    await saveClaim(harness.pool, 'aa', 'My version', 'Mine alone');
    await save(id, 'New words. [[my-claim:aa]]');
    expect((await findClaim(harness.pool, viewer, 'aa'))!.wording).toBe('My version');

    expect(await deleteClaim(harness.pool, 'aa')).toBe('in_text');
    await save(id, 'Gone.');
    expect(await findClaim(harness.pool, viewer, 'aa')).toMatchObject({
      wording: 'My version',
      note: 'Mine alone',
      places: [],
    });
    expect(await deleteClaim(harness.pool, 'aa')).toBe('deleted');
    expect(await deleteClaim(harness.pool, 'aa')).toBe('not_found');
  });

  it('says what is left to do', async () => {
    const good = await makeSource(harness.pool, 'Good Book', 'private');
    const critic = await makeSource(harness.pool, 'Critic', 'private');
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'So. [[my-claim:aa]]');
    const toDo = async (): Promise<string> => (await findClaim(harness.pool, viewer, 'aa'))!.toDo;

    expect(await toDo()).toBe('sources');
    await stand('aa', good, 'agrees');
    expect(await toDo()).toBe('nothing');
    await stand('aa', critic, 'disagrees');
    expect(await toDo()).toBe('answer');

    // Cited in some other piece is not an answer here.
    await makeEssay(harness.pool, 'Elsewhere', 'private', `Yes.[[cite:critic|1]]`);
    expect(await toDo()).toBe('answer');
    await save(id, `So. [[my-claim:aa]] But see this.[[cite:critic|45]]`);
    expect(await toDo()).toBe('nothing');
    await save(id, 'So. [[my-claim:aa]]');
    expect(await toDo()).toBe('answer');
    // An objection to a claim no longer made is not waiting for an answer.
    await save(id, 'Nothing.');
    expect(await toDo()).toBe('nothing');
  });

  it('lists claims in reading order, and once however often they are made', async () => {
    const manuscript = await makeManuscript(harness.pool, 'Dissertation', 'private');
    await makeEssay(harness.pool, 'A Loose Piece', 'private', 'L. [[my-claim:loose]]');
    const second = await makeEssay(
      harness.pool,
      'B Second',
      'private',
      'Two. [[my-claim:two]] One again. [[my-claim:one]]',
    );
    const first = await makeEssay(harness.pool, 'C First', 'private', 'One. [[my-claim:one]]');
    await startClaim(harness.pool, 'nowhere', 'Never placed');
    await addSection(harness.pool, manuscript, first.id, { depth: 0, role: 'body' });
    await addSection(harness.pool, manuscript, second.id, { depth: 0, role: 'body' });

    const claims = await listClaims(harness.pool, viewer);
    expect(claims.map((claim) => claim.code)).toEqual(['one', 'two', 'loose', 'nowhere']);
    expect(claims[0]!.places.map((place) => place.itemId)).toEqual([first.id, second.id]);
    expect(claims.filter((claim) => matchesFilter(claim, 'no-sources'))).toHaveLength(4);
  });

  it('is followed in the panel from text that is not saved yet', async () => {
    const critic = await makeSource(harness.pool, 'Critic', 'private');
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'Empty.');
    await startClaim(harness.pool, 'aa', 'Later');
    await startClaim(harness.pool, 'bb', 'Sooner');
    await stand('aa', critic, 'disagrees');

    const read = async (markdown: string) =>
      (await loadSectionMaterial(harness.pool, viewer, { essayId: id, markdown })).claims;
    const claims = await read('[[my-claim:bb]] and [[my-claim:aa]] and [[my-claim:bb]]');
    expect(claims.map((claim) => claim.code)).toEqual(['bb', 'aa']);
    expect(claims[1]!.sides).toMatchObject([
      { position: 'disagrees', sources: [{ slug: 'critic', cited: false }] },
    ]);
    const answered = await read(`[[my-claim:aa]][[cite:critic]]`);
    expect(answered[0]!.toDo).toBe('sources');
    expect(await read('None.')).toEqual([]);
  });

  it('gives a source its positions, and will not let it be deleted from under one', async () => {
    const book = await makeSource(harness.pool, 'Book', 'private');
    await startClaim(harness.pool, 'aa', 'First');
    await startClaim(harness.pool, 'bb', 'Second');
    await stand('aa', book, 'agrees');
    await stand('aa', book, 'partly');
    await stand('bb', book, 'disagrees');
    expect(
      (await listStandsOf(harness.pool, viewer, book)).map((s) => [s.wording, s.position]),
    ).toEqual([
      ['First', 'partly'],
      ['Second', 'disagrees'],
    ]);
    const { body } = await getPage(harness, `/admin/sources/${book}/edit`, admin);
    expect(body).toContain('/admin/arguments/bb');
    expect(await deleteSource(harness.pool, book)).toBe('claimed');

    const publicBook = await makeSource(harness.pool, 'Public Book', 'public');
    await stand('aa', publicBook, 'agrees');
    const seen = await getPage(harness, `/sources/public-book`, new Map());
    expect(seen.statusCode).toBe(200);
    expect(seen.body).not.toMatch(/First|Says so|Agrees/);
    expect((await listClaims(harness.pool, ANONYMOUS))[0]!.sources).toHaveLength(1);
  });

  it('is worked on through ordinary forms', async () => {
    const book = await makeSource(harness.pool, 'Book', 'private');
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'So. [[my-claim:aa]]');
    const page = await getPage(harness, '/admin/arguments/aa', admin);
    expect(page.body).toContain('name="returnTo" value="/admin/arguments/aa"');
    const _csrf = page.csrf;
    const returnTo = '/admin/arguments/aa';
    const post = (path: string, fields: Record<string, string>) =>
      postForm(harness, `/admin/claims/aa${path}`, admin, { _csrf, returnTo, ...fields });

    expect((await post('', { wording: 'Mine', note: '' })).location).toBe(
      '/admin/arguments/aa?msg=claim_saved',
    );
    expect((await post('', { wording: ' ', note: '' })).location).toContain('claim_unworded');
    const added = await post('/sources', { sourceSlug: 'book', position: 'agrees', pages: '9' });
    expect(added.location).toContain('claim_source_saved');
    // Adding it again must not wipe what is recorded; editing it may.
    const again = await post('/sources', { sourceSlug: 'book', position: 'disagrees' });
    expect(again.location).toContain('claim_source_there');
    const recorded = async () => (await findClaim(harness.pool, viewer, 'aa'))!.sources[0];
    expect(await recorded()).toMatchObject({ position: 'agrees', pages: '9' });
    await post('/sources', { sourceId: String(book), position: 'partly', pages: '10' });
    expect(await recorded()).toMatchObject({ position: 'partly', pages: '10' });

    for (const bad of [
      { sourceSlug: 'no-such', position: 'agrees' },
      { sourceSlug: 'book', position: 'maybe' },
      { sourceId: String(id), position: 'agrees' },
    ] as Record<string, string>[]) {
      expect((await post('/sources', bad)).location).toContain('claim_source_invalid');
    }

    const shown = await getPage(harness, '/admin/arguments', admin);
    expect(shown.body).toContain('Mine');
    expect(shown.body).toContain(`/admin/essays/${id}/edit#claim-aa`);
    const none = await getPage(harness, '/admin/arguments?show=no-sources', admin);
    expect(none.body).toContain('No claims like that.');

    expect((await post('/delete', {})).location).toContain('claim_in_text');
    await post(`/sources/${book}/remove`, {});
    expect((await findClaim(harness.pool, viewer, 'aa'))!.sources).toEqual([]);
    await save(id, 'Nothing.');
    expect((await post('/delete', {})).location).toBe('/admin/arguments?msg=claim_deleted');
  });

  it('starts from the editor, and is offered again by its words', async () => {
    const { id } = await makeEssay(harness.pool, 'Chapter', 'private', 'So.');
    const { csrf } = await getPage(harness, `/admin/essays/${id}/edit`, admin);
    const start = (selected: string) =>
      postForm(harness, '/admin/claims/zz/start', admin, { _csrf: csrf, selected, before: 'x' });
    expect((await start('The embassy knew.')).statusCode).toBe(200);
    // Pressed twice, or a code already in use: the first wording stands.
    await start('Something else.');

    const search = async (q: string): Promise<unknown> =>
      JSON.parse((await getPage(harness, `/admin/claim-search?q=${q}`, admin)).body);
    expect(await search('knew%20EMBASSY')).toEqual({
      total: 1,
      claims: [{ code: 'zz', wording: 'The embassy knew.', where: 'No longer in the text' }],
    });
    expect(await search('else')).toEqual({ total: 0, claims: [] });
  });

  it('is nobody else’s business', async () => {
    await startClaim(harness.pool, 'aa', 'Secret');
    for (const url of ['/admin/arguments', '/admin/arguments/aa', '/admin/claim-search?q=']) {
      const { statusCode, body } = await getPage(harness, url, new Map());
      expect(statusCode).not.toBe(200);
      expect(body).not.toContain('Secret');
    }
    expect((await getPage(harness, '/admin/arguments/none', admin)).statusCode).toBe(404);
  });
});
