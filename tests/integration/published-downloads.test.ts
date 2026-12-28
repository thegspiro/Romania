/**
 * Publishing a compiled document for public download.
 *
 * A compiled file is the one object in this application that holds every
 * section at once, so it is the single place a mistake would disclose
 * everything to everybody. Until now the answer was to serve one to nobody but
 * an authenticated administrator. Making one downloadable is therefore not a
 * relaxation of that rule but a replacement of it by two stricter ones, and
 * both are pinned here:
 *
 *   1. **Publishing is a deliberate act with conditions.** Compiling makes
 *      nothing downloadable; an administrator publishes one build, and the
 *      build must have been assembled for the public, have finished, have
 *      produced bytes, have a record of what went into it, and contain nothing
 *      that is no longer published.
 *   2. **The bytes are re-checked on every request.** A file was written once
 *      and cannot know that a chapter was withdrawn afterwards, so the question
 *      is asked again at each download and the answer is 404 -- never 403,
 *      which would confirm the manuscript exists at that slug.
 *
 * Requires MySQL. Without one the suite skips rather than fails; check the
 * output before believing a green run covered this.
 */
import { rm } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import {
  cookieHeader,
  createHarness,
  csrfFrom,
  databaseAvailable,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay, makeManuscript, sourceInput } from './fixtures.js';
import { execute, queryOne, queryRows } from '../../src/db/pool.js';
import { addSection, deleteManuscript, findManuscriptById } from '../../src/content/manuscripts.js';
import {
  findBuild,
  findPublicDownload,
  publishBuild,
  requestBuild,
  stagingKey,
  withdrawBuild,
  type BuildAudience,
  type BuildFormat,
} from '../../src/content/builds.js';
import { setEssayVisibility, deleteEssay } from '../../src/content/essays.js';
import { createSource, findSourceById } from '../../src/content/sources.js';
import { setEventBounds } from '../../src/content/timeline.js';
import {
  emptyGovernmentInput,
  type GovernmentRecordInput,
} from '../../src/content/government-records.js';
import { insertFileObject } from '../../src/files/repository.js';
import { storeBuffer } from '../../src/files/storage.js';
import { adminViewer, type Visibility } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-published-download-test-files';
const available = await databaseAvailable();

describe.skipIf(!available)('published downloads', () => {
  let harness: Harness;
  let admin: ReturnType<typeof adminViewer>;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
    admin = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  /** A published manuscript of two published chapters. */
  async function manuscript(visibility: Visibility = 'public'): Promise<{
    id: number;
    slug: string;
    chapters: number[];
  }> {
    const id = await makeManuscript(harness.pool, 'A Dissertation', visibility);
    const first = await makeEssay(
      harness.pool,
      'Opening Chapter',
      'public',
      '# Opening\n\nThe first chapter.',
    );
    const last = await makeEssay(
      harness.pool,
      'Closing Chapter',
      'public',
      '# Closing\n\nThe last chapter.',
    );
    for (const chapter of [first.id, last.id]) {
      const outcome = await addSection(harness.pool, id, chapter, { depth: 0, role: 'body' });
      expect(outcome.ok).toBe(true);
    }
    const record = await findManuscriptById(harness.pool, id, admin);
    expect(record).not.toBeNull();
    return { id, slug: record!.slug, chapters: [first.id, last.id] };
  }

  /** A source, with its slug for a `[[cite:...]]` and its id for the record. */
  async function source(
    title: string,
    visibility: Visibility,
    government?: Partial<GovernmentRecordInput>,
  ): Promise<{ id: number; slug: string }> {
    const sourceId = await createSource(
      harness.pool,
      sourceInput({
        title,
        visibility,
        ...(government === undefined
          ? {}
          : { government: { ...emptyGovernmentInput(), ...government } }),
      }),
    );
    const record = await findSourceById(harness.pool, sourceId, admin);
    return { id: sourceId, slug: record!.slug };
  }

  /**
   * A published manuscript whose one published chapter cites a published
   * State cable, with its CREST number catalogued, and a private source.
   */
  async function citingManuscript(): Promise<{
    id: number;
    slug: string;
    chapter: number;
    cable: number;
    hidden: number;
  }> {
    const cable = await source('Situation in Romania', 'public', {
      crestNumber: 'CIA-RDP82-00457R000400330004-2',
    });
    const hidden = await source('Informant File', 'private');
    const id = await makeManuscript(harness.pool, 'A Dissertation', 'public');
    const chapter = await makeEssay(
      harness.pool,
      'Cited Chapter',
      'public',
      `# Cited\n\nAs reported.[[cite:${cable.slug}|3]] Not for print.[[cite:${hidden.slug}]]`,
    );
    const outcome = await addSection(harness.pool, id, chapter.id, { depth: 0, role: 'body' });
    expect(outcome.ok).toBe(true);
    const record = await findManuscriptById(harness.pool, id, admin);
    return { id, slug: record!.slug, chapter: chapter.id, cable: cable.id, hidden: hidden.id };
  }

  async function slugOf(id: number): Promise<string> {
    const row = await queryOne<RowDataPacket & { slug: string }>(
      harness.pool,
      'SELECT slug FROM content_item WHERE id = ?',
      [id],
    );
    return String(row!.slug);
  }

  /**
   * A published manuscript whose one chapter names people and embeds a
   * chronology -- everything in it public unless said otherwise.
   *
   * - `named` is mentioned without display text, so its title is printed.
   * - `described` is mentioned with the operator's own words, so it is not.
   * - `withheld` is private and mentioned without display text: the marker.
   * - The timeline runs 1940-1943 and holds `pogrom` (dated, at `place`) and
   *   `killing` (undated, placed after the pogrom and before `armistice`).
   *   The armistice falls outside the range, so it is printed only as the
   *   anchor named in the killing's label.
   */
  async function chroniclingManuscript(): Promise<{
    id: number;
    slug: string;
    chapter: number;
    named: number;
    described: number;
    withheld: number;
    place: number;
    pogrom: number;
    killing: number;
    armistice: number;
  }> {
    const named = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
    const described = await makeEntity(harness.pool, 'person', 'Mihai Antonescu', 'public');
    const withheld = await makeEntity(harness.pool, 'person', 'Maria Doe', 'private');
    const place = await makeEntity(harness.pool, 'place', 'Iasi', 'public');
    const pogrom = await makeEntity(harness.pool, 'event', 'The pogrom', 'public', {
      startDate: '1941-06-29',
      startPrecision: 'day',
      placeSlug: await slugOf(place),
    });
    const armistice = await makeEntity(harness.pool, 'event', 'The armistice', 'public', {
      startDate: '1944-08-23',
      startPrecision: 'day',
    });
    const killing = await makeEntity(harness.pool, 'event', 'A contested killing', 'public', {
      startPrecision: 'year',
    });
    await setEventBounds(harness.pool, killing, {
      afterSlugs: [await slugOf(pogrom)],
      beforeSlugs: [await slugOf(armistice)],
      visibility: 'public',
    });

    const id = await makeManuscript(harness.pool, 'A Dissertation', 'public');
    const chapter = await makeEssay(
      harness.pool,
      'Chronicled Chapter',
      'public',
      [
        '# Chronicled',
        '',
        `[[person:${await slugOf(named)}]] met [[person:${await slugOf(described)}|his cousin]]`,
        `and [[person:${await slugOf(withheld)}]].`,
        '',
        '```timeline',
        'from: 1940',
        'to: 1943',
        '```',
      ].join('\n'),
    );
    const outcome = await addSection(harness.pool, id, chapter.id, { depth: 0, role: 'body' });
    expect(outcome.ok).toBe(true);
    const record = await findManuscriptById(harness.pool, id, admin);
    return {
      id,
      slug: record!.slug,
      chapter: chapter.id,
      named,
      described,
      withheld,
      place,
      pogrom,
      killing,
      armistice,
    };
  }

  async function setVisibility(id: number, visibility: Visibility): Promise<void> {
    await execute(harness.pool, 'UPDATE content_item SET visibility = ? WHERE id = ?', [
      visibility,
      id,
    ]);
  }

  /**
   * Compiles a build and pretends the worker finished it.
   *
   * The bytes name a chapter, so a leak shows up as content rather than only
   * as a status code.
   */
  async function compiled(
    manuscriptId: number,
    options: { audience?: BuildAudience; format?: BuildFormat; finish?: boolean } = {},
  ): Promise<number> {
    const record = await findManuscriptById(harness.pool, manuscriptId, admin);
    const build = await requestBuild(harness.pool, harness.config, harness.storage, record!, {
      format: options.format ?? 'html',
      audience: options.audience ?? 'public',
      requestedBy: harness.userId,
    });

    if (options.finish === false) return build.buildId;

    const stored = await storeBuffer(
      harness.storage,
      Buffer.from('<h1>Opening</h1><h1>Closing</h1>'),
    );
    const fileObjectId = await insertFileObject(harness.pool, {
      sha256: stored.sha256,
      byteSize: stored.byteSize,
      mimeType: 'text/html',
      originalFilename: 'document.html',
      storageKey: stored.storageKey,
    });
    await execute(
      harness.pool,
      `UPDATE manuscript_build SET state = 'succeeded', file_object_id = ? WHERE id = ?`,
      [fileObjectId, build.buildId],
    );
    return build.buildId;
  }

  describe('an image in a chapter', () => {
    it('is embedded for an administrator and never in a public build', async () => {
      const stored = await storeBuffer(harness.storage, Buffer.from('a photograph'));
      const fileId = await insertFileObject(harness.pool, {
        sha256: stored.sha256,
        byteSize: stored.byteSize,
        mimeType: 'image/jpeg',
        originalFilename: 'photo.jpg',
        storageKey: stored.storageKey,
      });
      const owner = await source('A Photograph', 'public');
      await execute(
        harness.pool,
        'UPDATE source_detail SET file_object_id = ? WHERE content_item_id = ?',
        [fileId, owner.id],
      );
      const src = `/files/${fileId}/original`;
      const { id } = await manuscript();
      const chapter = await makeEssay(
        harness.pool,
        'Illustrated Chapter',
        'public',
        `![The square](${src})`,
      );
      await addSection(harness.pool, id, chapter.id, { depth: 0, role: 'body' });

      const staged = async (audience: BuildAudience): Promise<unknown> => {
        const buildId = await compiled(id, { audience, finish: false });
        const stream = await harness.storage.openRead(stagingKey(buildId, 'images.json'));
        return JSON.parse(await text(stream)) as unknown;
      };

      expect(await staged('admin')).toEqual([
        { src, storageKey: stored.storageKey, extension: 'jpg' },
      ]);
      expect(await staged('public')).toEqual([]);
    });
  });

  describe('what went into the document', () => {
    it('records every assembled section, and only those', async () => {
      const { id, chapters } = await manuscript();
      const buildId = await compiled(id);

      const rows = await queryRows<RowDataPacket & { content_item_id: number }>(
        harness.pool,
        'SELECT content_item_id FROM manuscript_build_item WHERE build_id = ? ORDER BY content_item_id',
        [buildId],
      );
      expect(rows.map((row) => Number(row.content_item_id))).toEqual(
        [...chapters].sort((a, b) => a - b),
      );
    });

    it('records only what the audience could see', async () => {
      const { id } = await manuscript();
      const hidden = await makeEssay(harness.pool, 'Withheld Chapter', 'private', '# Withheld');
      await addSection(harness.pool, id, hidden.id, { depth: 0, role: 'body' });

      const publicBuild = await compiled(id, { audience: 'public' });
      const adminBuild = await compiled(id, { audience: 'admin' });

      const build = await findBuild(harness.pool, publicBuild);
      expect(build?.itemCount).toBe(2);
      expect((await findBuild(harness.pool, adminBuild))?.itemCount).toBe(3);
    });

    it('records every source the document cites, and none it withheld', async () => {
      // A cited source's catalogue is printed into the file -- its CSL record
      // and what a government record fills in -- so it has to pass the same
      // re-check as a chapter. A private one is withheld from a public build
      // and put nothing in it, so recording it would only block publishing.
      const { id, chapter, cable, hidden } = await citingManuscript();
      const publicBuild = await compiled(id, { audience: 'public' });
      const adminBuild = await compiled(id, { audience: 'admin' });

      const recorded = async (buildId: number): Promise<number[]> =>
        (
          await queryRows<RowDataPacket & { content_item_id: number }>(
            harness.pool,
            'SELECT content_item_id FROM manuscript_build_item WHERE build_id = ? ORDER BY content_item_id',
            [buildId],
          )
        ).map((row) => Number(row.content_item_id));

      expect(await recorded(publicBuild)).toEqual([chapter, cable].sort((a, b) => a - b));
      expect(await recorded(adminBuild)).toEqual([chapter, cable, hidden].sort((a, b) => a - b));
    });

    it('records a source once when it is both a section and cited', async () => {
      // The outline accepts any item, so a source can be a section too. Two
      // rows for it would break the table's primary key and fail the build.
      const { id, chapter, cable } = await citingManuscript();
      const added = await addSection(harness.pool, id, cable, { depth: 0, role: 'appendix' });
      expect(added.ok).toBe(true);

      const buildId = await compiled(id);
      const rows = await queryRows<RowDataPacket & { content_item_id: number }>(
        harness.pool,
        'SELECT content_item_id FROM manuscript_build_item WHERE build_id = ? ORDER BY content_item_id',
        [buildId],
      );
      expect(rows.map((row) => Number(row.content_item_id))).toEqual(
        [chapter, cable].sort((a, b) => a - b),
      );
    });

    it('records every item whose title it printed, and nothing it did not', async () => {
      // A mention without display text prints the target's title, and a
      // chronology prints events, their places, and the events an undated one
      // is placed by. Display text the operator wrote puts nothing of the
      // target's record in the file, and a withheld target prints the marker.
      const c = await chroniclingManuscript();
      const buildId = await compiled(c.id);
      const rows = await queryRows<RowDataPacket & { content_item_id: number }>(
        harness.pool,
        'SELECT content_item_id FROM manuscript_build_item WHERE build_id = ? ORDER BY content_item_id',
        [buildId],
      );
      expect(rows.map((row) => Number(row.content_item_id))).toEqual(
        [c.chapter, c.named, c.place, c.pogrom, c.killing, c.armistice].sort((a, b) => a - b),
      );
    });

    it('survives the deletion of a chapter, so the record cannot shrink', async () => {
      // Deliberately no foreign key: a cascade would delete the row and leave
      // a build that looks like it contains less and is therefore *more*
      // servable. The row stands, and the re-check fails on it instead.
      const { id, chapters } = await manuscript();
      const buildId = await compiled(id);

      expect(await deleteEssay(harness.pool, chapters[0]!)).toBe('deleted');

      const build = await findBuild(harness.pool, buildId);
      expect(build?.itemCount).toBe(2);
    });
  });

  describe('publishing', () => {
    it('refuses a build that has not finished', async () => {
      const { id } = await manuscript();
      const buildId = await compiled(id, { finish: false });

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'not_succeeded',
      });
    });

    it('refuses a build that produced no file', async () => {
      const { id } = await manuscript();
      const buildId = await compiled(id, { finish: false });
      await execute(harness.pool, `UPDATE manuscript_build SET state = 'succeeded' WHERE id = ?`, [
        buildId,
      ]);

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'no_output',
      });
    });

    it('refuses an administrator build, whatever else is true of it', async () => {
      // The one that matters most: this document was assembled with an admin
      // viewer, so it contains the private material in full.
      const { id } = await manuscript();
      const buildId = await compiled(id, { audience: 'admin' });

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'not_public_audience',
      });
    });

    it('refuses while the manuscript itself is unpublished', async () => {
      const { id } = await manuscript('private');
      const buildId = await compiled(id);

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'manuscript_not_public',
      });
    });

    it('refuses a build compiled before this application recorded its contents', async () => {
      // How a document compiled before the withholding fix is kept out of
      // public reach without a version flag to remember: it has no recorded
      // items, so nothing about it can be re-checked.
      const { id } = await manuscript();
      const buildId = await compiled(id);
      await execute(harness.pool, 'DELETE FROM manuscript_build_item WHERE build_id = ?', [
        buildId,
      ]);

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'no_recorded_items',
      });
    });

    it('refuses once a chapter it contains has been unpublished', async () => {
      const { id, chapters } = await manuscript();
      const buildId = await compiled(id);
      await setEssayVisibility(harness.pool, chapters[0]!, 'private');

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'contains_unpublished',
      });
    });

    it('refuses once a source it cites has been unpublished', async () => {
      const { id, cable } = await citingManuscript();
      const buildId = await compiled(id);
      await setVisibility(cable, 'private');

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'contains_unpublished',
      });
    });

    it('refuses once a person whose name it printed has been unpublished', async () => {
      const c = await chroniclingManuscript();
      const buildId = await compiled(c.id);
      await setVisibility(c.named, 'private');

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({
        ok: false,
        reason: 'contains_unpublished',
      });
    });

    it('publishes a build whose private mention was withheld from it', async () => {
      const c = await chroniclingManuscript();
      const buildId = await compiled(c.id);
      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });
    });

    it('publishes a build whose only private citation was withheld from it', async () => {
      const { id } = await citingManuscript();
      const buildId = await compiled(id);
      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });
    });

    it('publishes a clean build and records who did it', async () => {
      const { id } = await manuscript();
      const buildId = await compiled(id);

      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });

      const build = await findBuild(harness.pool, buildId);
      expect(build?.publishedAt).not.toBeNull();
      expect(build?.publishedBy).toBe(harness.userId);
    });

    it('leaves at most one published build per manuscript', async () => {
      const { id } = await manuscript();
      const first = await compiled(id);
      const second = await compiled(id);

      expect(await publishBuild(harness.pool, first, harness.userId)).toEqual({ ok: true });
      expect(await publishBuild(harness.pool, second, harness.userId)).toEqual({ ok: true });

      expect((await findBuild(harness.pool, first))?.publishedAt).toBeNull();
      expect((await findBuild(harness.pool, second))?.publishedAt).not.toBeNull();

      // Not an application rule that could be forgotten: the publication table
      // is keyed on the manuscript, so a second published build has nowhere to
      // go.
      const row = await queryOne<RowDataPacket & { total: number }>(
        harness.pool,
        'SELECT COUNT(*) AS total FROM manuscript_published_build WHERE manuscript_item_id = ?',
        [id],
      );
      expect(Number(row?.total)).toBe(1);
    });

    it('takes the publication with the manuscript when it is deleted', async () => {
      // The row is reachable by two cascade paths at once -- from the
      // manuscript's content_item and from the build -- and both fire on this
      // delete. Pinned because a schema that errors here would make a
      // published manuscript undeletable.
      const { id } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      expect(await deleteManuscript(harness.pool, id)).toBe(true);

      const row = await queryOne<RowDataPacket & { total: number }>(
        harness.pool,
        'SELECT COUNT(*) AS total FROM manuscript_published_build',
        [],
      );
      expect(Number(row?.total)).toBe(0);
    });

    it('withdraws a published build', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      expect(await withdrawBuild(harness.pool, buildId)).toBe(true);
      expect(await findPublicDownload(harness.pool, slug)).toBeNull();
      // Nothing left to withdraw the second time.
      expect(await withdrawBuild(harness.pool, buildId)).toBe(false);
    });
  });

  describe('the download route', () => {
    async function get(slug: string, cookie?: string) {
      return harness.app.inject({
        method: 'GET',
        url: `/manuscripts/${slug}/download`,
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      });
    }

    it('404s a manuscript with nothing published', async () => {
      const { slug } = await manuscript();
      const response = await get(slug);
      expect(response.statusCode).toBe(404);
    });

    it('serves a published build as an attachment', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      const response = await get(slug);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-disposition']).toBe(`attachment; filename="${slug}.html"`);
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.body).toContain('Opening');
    });

    it('stops serving the moment a chapter inside it is unpublished', async () => {
      // The property the whole design exists for: the bytes were written once
      // and cannot know. So the question is asked again, now.
      const { id, slug, chapters } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);
      expect((await get(slug)).statusCode).toBe(200);

      await setEssayVisibility(harness.pool, chapters[1]!, 'private');

      const response = await get(slug);
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('Closing');

      // And to an administrator too: the route answers about the public
      // document, not about who is asking.
      const jar = await signIn(harness);
      expect((await get(slug, cookieHeader(jar))).statusCode).toBe(404);
    });

    it('stops serving the moment a source it cites is unpublished', async () => {
      // The bibliography printed the source's catalogue, CREST number
      // included. Withdrawing the source has to withdraw that too, and for
      // bytes written once the only way is to stop serving them.
      const { id, slug, cable } = await citingManuscript();
      const buildId = await compiled(id);
      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });
      expect((await get(slug)).statusCode).toBe(200);

      await setVisibility(cable, 'private');
      expect((await get(slug)).statusCode).toBe(404);
      expect(await findPublicDownload(harness.pool, slug)).toBeNull();

      // Publishing the source again is enough: nothing was rewritten.
      await setVisibility(cable, 'public');
      expect((await get(slug)).statusCode).toBe(200);
    });

    it('stops serving the moment anything whose title it printed is unpublished', async () => {
      const c = await chroniclingManuscript();
      const buildId = await compiled(c.id);
      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });
      expect((await get(c.slug)).statusCode).toBe(200);

      // The mentioned person, an event in the chronology, its place, and the
      // anchor named only in an undated event's label: each one alone.
      for (const item of [c.named, c.pogrom, c.place, c.killing, c.armistice]) {
        await setVisibility(item, 'private');
        expect((await get(c.slug)).statusCode).toBe(404);
        expect(await findPublicDownload(harness.pool, c.slug)).toBeNull();
        await setVisibility(item, 'public');
        expect((await get(c.slug)).statusCode).toBe(200);
      }
    });

    it('keeps serving when a person named only in display text is unpublished', async () => {
      // The file holds the operator's words, not the person's record, so
      // there is nothing of theirs to withdraw.
      const c = await chroniclingManuscript();
      const buildId = await compiled(c.id);
      expect(await publishBuild(harness.pool, buildId, harness.userId)).toEqual({ ok: true });

      await setVisibility(c.described, 'private');
      expect((await get(c.slug)).statusCode).toBe(200);
    });

    it('stops serving when a chapter inside it is deleted', async () => {
      const { id, slug, chapters } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      expect(await deleteEssay(harness.pool, chapters[0]!)).toBe('deleted');
      expect((await get(slug)).statusCode).toBe(404);
    });

    it('stops serving when the manuscript itself is unpublished', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      // Exactly what the application does: a plain UPDATE that revisits
      // nothing derived from it.
      await execute(harness.pool, `UPDATE content_item SET visibility = 'private' WHERE id = ?`, [
        id,
      ]);

      expect((await get(slug)).statusCode).toBe(404);
    });

    it('404s rather than 403s, and says nothing about what exists', async () => {
      const { id, slug } = await manuscript('private');
      await compiled(id);

      const response = await get(slug);
      expect(response.statusCode).toBe(404);
      expect(response.statusCode).not.toBe(403);
      expect(response.body).not.toContain('A Dissertation');

      const unknown = await get('no-such-manuscript');
      expect(unknown.statusCode).toBe(404);
    });

    it('never reaches the compiled bytes through the file route', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);
      await publishBuild(harness.pool, buildId, harness.userId);

      const build = await findBuild(harness.pool, buildId);
      const response = await harness.app.inject({
        method: 'GET',
        url: `/files/${build!.fileObjectId}/original`,
      });
      // No artifact or source owns a compiled build, so that route 404s for
      // one. Publishing a download must not have changed that.
      expect(response.statusCode).toBe(404);
      expect((await get(slug)).statusCode).toBe(200);
    });
  });

  describe('the pages', () => {
    it('offers the download on the manuscript page only once it is published', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);

      const before = await harness.app.inject({ method: 'GET', url: `/manuscripts/${slug}` });
      expect(before.body).not.toContain(`/manuscripts/${slug}/download`);

      await publishBuild(harness.pool, buildId, harness.userId);

      const after = await harness.app.inject({ method: 'GET', url: `/manuscripts/${slug}` });
      expect(after.body).toContain(`/manuscripts/${slug}/download`);
    });

    it('publishes and withdraws through the admin form, and audits both', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);

      const jar = await signIn(harness);
      const outline = await harness.app.inject({
        method: 'GET',
        url: `/admin/manuscripts/${id}/outline`,
        headers: { cookie: cookieHeader(jar) },
      });
      const csrf = csrfFrom(outline.body);

      const publish = await harness.app.inject({
        method: 'POST',
        url: `/admin/manuscripts/${id}/builds/${buildId}/publish`,
        headers: { cookie: cookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
        payload: `_csrf=${encodeURIComponent(csrf)}`,
      });
      expect(publish.statusCode).toBe(302);
      expect(publish.headers.location).toBe(`/admin/manuscripts/${id}/outline?msg=build_published`);
      expect((await get(slug)).statusCode).toBe(200);

      const withdraw = await harness.app.inject({
        method: 'POST',
        url: `/admin/manuscripts/${id}/builds/${buildId}/withdraw`,
        headers: { cookie: cookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
        payload: `_csrf=${encodeURIComponent(csrf)}`,
      });
      expect(withdraw.statusCode).toBe(302);
      expect((await get(slug)).statusCode).toBe(404);

      const actions = await queryRows<RowDataPacket & { action: string }>(
        harness.pool,
        `SELECT action FROM audit_log WHERE action LIKE 'build.%' ORDER BY id`,
        [],
      );
      expect(actions.map((row) => row.action)).toEqual(['build.publish', 'build.withdraw']);
    });

    it('reports the reason a build cannot be published', async () => {
      const { id } = await manuscript();
      const buildId = await compiled(id, { audience: 'admin' });

      const jar = await signIn(harness);
      const response = await harness.app.inject({
        method: 'POST',
        url: `/admin/manuscripts/${id}/builds/${buildId}/publish`,
        headers: { cookie: cookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
        payload: `_csrf=${encodeURIComponent(
          csrfFrom(
            (
              await harness.app.inject({
                method: 'GET',
                url: `/admin/manuscripts/${id}/outline`,
                headers: { cookie: cookieHeader(jar) },
              })
            ).body,
          ),
        )}`,
      });
      expect(response.headers.location).toBe(
        `/admin/manuscripts/${id}/outline?msg=build_not_public_audience`,
      );
    });

    it('needs an authenticated administrator to publish at all', async () => {
      const { id, slug } = await manuscript();
      const buildId = await compiled(id);

      const response = await harness.app.inject({
        method: 'POST',
        url: `/admin/manuscripts/${id}/builds/${buildId}/publish`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: '_csrf=nonsense',
      });
      expect(response.statusCode).not.toBe(200);

      // Nothing was published, so the public route still has nothing to serve.
      expect((await findBuild(harness.pool, buildId))?.publishedAt).toBeNull();
      expect((await get(slug)).statusCode).toBe(404);
    });

    async function get(slug: string, cookie?: string) {
      return harness.app.inject({
        method: 'GET',
        url: `/manuscripts/${slug}/download`,
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      });
    }
  });
});
