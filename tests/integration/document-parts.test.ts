/**
 * Front and back matter: what is printed, in which order, and what a switch
 * does. Every part goes through the reader's filter like a chapter, because an
 * abstract that names a private person would disclose them in every copy.
 */
import { readFile, rm } from 'node:fs/promises';
import { listOpenMarks } from '../../src/content/writing-marks.js';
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
import { makeEntity, makeEssay, makeSource } from './fixtures.js';
import { execute, queryOne } from '../../src/db/pool.js';
import {
  addSection,
  assembleDocument,
  createManuscript,
  findManuscriptById,
  listSections,
  type DocumentChoices,
  type ManuscriptInput,
} from '../../src/content/manuscripts.js';
import { PARTS, listParts, type Part } from '../../src/content/document-parts.js';
import {
  buildFilename,
  findBuild,
  publishBuild,
  requestBuild,
  stagingKey,
} from '../../src/content/builds.js';
import { resolveStoragePath } from '../../src/files/storage.js';
import { findEssayById } from '../../src/content/essays.js';
import { ANONYMOUS, adminViewer, type Viewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-parts-test-files';

const available = await databaseAvailable();

describe.skipIf(!available)('front and back matter', () => {
  let harness: Harness;
  let admin: Viewer;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
    admin = adminViewer(harness.userId);
  });
  afterAll(async () => {
    await harness?.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  /** Two chapters, the first with a section under it, and two appendices. */
  async function dissertation(changes: Partial<ManuscriptInput> = {}) {
    const id = await createManuscript(harness.pool, {
      title: 'An Invented Study',
      subtitle: '',
      summary: '',
      visibility: 'public',
      noindex: false,
      authorName: 'A. Researcher',
      degree: 'Doctor of Philosophy',
      institution: 'A University',
      submittedOn: '2027-05-01',
      abstractMarkdown: 'What it argues.',
      acknowledgementsMarkdown: 'With thanks.',
      numberSections: true,
      partTexts: { committee: 'Jane Roe, Chair\nJohn Roe', dedication: 'For them.', vita: 'Born.' },
      ...changes,
    });
    const place = async (title: string, body: string, depth: number, role: 'body' | 'appendix') => {
      const essay = await makeEssay(harness.pool, title, 'public', body);
      const added = await addSection(harness.pool, id, essay.id, { depth, role });
      if (!added.ok) throw new Error(added.reason);
      return added.sectionId;
    };
    return {
      id,
      first: await place('First Chapter', '## Inside\n\nOne.', 0, 'body'),
      under: await place('Under First', 'Two.', 1, 'body'),
      second: await place('Second Chapter', 'Three.', 0, 'body'),
      appendix: await place('Appendix A', 'Four.', 0, 'appendix'),
      appendixUnder: await place('Appendix A Detail', 'Five.', 1, 'appendix'),
    };
  }

  async function assemble(id: number, viewer: Viewer = admin, choices: DocumentChoices = {}) {
    const manuscript = (await findManuscriptById(harness.pool, id, admin))!;
    return assembleDocument(harness.pool, manuscript, viewer, choices);
  }

  const markers = (markdown: string): string[] =>
    [...markdown.matchAll(/^::: \{\.dsp-part name="([a-z_]+)"/gm)].map((match) => match[1]!);

  it('prints every part with something in it, in order', async () => {
    const { id } = await dissertation();
    const { markdown } = await assemble(id);

    expect(markers(markdown)).toEqual([
      'title_page',
      'copyright',
      'committee',
      'abstract',
      'dedication',
      'acknowledgments',
      'contents',
      'tables',
      'figures',
      'main',
      'appendix',
      'vita',
    ]);
    expect(markdown).toContain('Doctor of Philosophy');
    expect(markdown).toContain('May 1, 2027');
    expect(markdown).toContain('© 2027 A\\. Researcher');
    expect(markdown).toContain('# Acknowledgments\n\nWith thanks.');
    expect(markdown).toContain('Jane Roe, Chair');
    // A piece whose headings start at ## sits directly under its title.
    expect(markdown).toContain('# First Chapter {#sec-essay-first-chapter}\n\n## Inside');
  });

  it('puts the bibliography before the vita, under its own heading', async () => {
    await makeSource(harness.pool, 'A Source', 'public');
    const { id } = await dissertation({ abstractMarkdown: 'As shown.[[cite:a-source|4]]' });
    const { markdown, bibliography } = await assemble(id);

    expect(bibliography).toHaveLength(1);
    expect(markdown).toContain('As shown.[@a-source, 4]');
    expect(markdown).toContain('# Bibliography\n\n::: {#refs}\n:::');
    expect(markdown.indexOf('# Bibliography')).toBeLessThan(markdown.indexOf('# Vita'));
  });

  it('withholds in every part what its reader may not see', async () => {
    const text = 'On [[person:maria-doe]] and [[person:open-name]].[[cite:a-secret-file]]';
    const secret = await makeEntity(harness.pool, 'person', 'Maria Doe', 'private');
    const open = await makeEntity(harness.pool, 'person', 'Open Name', 'public');
    await makeSource(harness.pool, 'A Secret File', 'private');
    const { id } = await dissertation({
      abstractMarkdown: text,
      acknowledgementsMarkdown: text,
      partTexts: {
        committee: `${text} [[come-back:abc12345]]`,
        dedication: text,
        abbreviations: text,
        translation_note: text,
        vita: text,
      },
    });

    const asPublic = await assemble(id, ANONYMOUS);
    expect(JSON.stringify(asPublic.markdown)).not.toMatch(
      /maria-doe|Maria Doe|secret-file|abc12345/,
    );
    expect(asPublic.markdown.match(/Open Name/g)).toHaveLength(7);
    // Its title is in the file, so unpublishing it has to stop a download.
    expect(asPublic.itemIds).toContain(open);
    expect(asPublic.itemIds).not.toContain(secret);

    expect((await assemble(id)).markdown).toContain('Maria Doe');
  });

  it('counts a missing source in a part, and only if the part is printed', async () => {
    const { id } = await dissertation({
      abstractMarkdown: 'A claim [[source-needed:aa11]] and [[come-back:bb22]].',
    });
    const whole = await assemble(id);
    expect(whole.sourceNeededCount).toBe(1);
    expect(whole.markdown).not.toContain('come');
    const without = await assemble(id, admin, { parts: new Set<Part>(['title_page']) });
    expect(without.sourceNeededCount).toBe(0);
  });

  it('switches parts off for good or for one file, and keeps their text', async () => {
    const { id, appendix } = await dissertation();
    const jar = await signIn(harness);
    const { csrf } = await getPage(harness, `/admin/manuscripts/${id}/outline`, jar);
    const saved = await postForm(harness, `/admin/manuscripts/${id}/parts`, jar, {
      _csrf: csrf,
      part_title_page: 'on',
      part_abstract: 'on',
    });
    expect(saved.location).toContain('msg=parts_saved');

    const usual = await assemble(id);
    expect(markers(usual.markdown)).toEqual(['title_page', 'abstract', 'main']);
    // The section under the appendix goes with it, and nothing links to either.
    expect(usual.markdown).not.toContain('Appendix A');
    expect(usual.sectionsLeftOut).toEqual(['Appendix A', 'Appendix A Detail']);

    // One file may differ, and the usual choice stays.
    const once = await assemble(id, admin, { parts: new Set(PARTS), sectionsOff: new Set() });
    expect(once.markdown).toContain('For them.');
    expect(once.markdown).toContain('Appendix A Detail');
    const manuscript = (await findManuscriptById(harness.pool, id, admin))!;
    const parts = await listParts(harness.pool, manuscript);
    expect(parts.find((part) => part.part === 'dedication')).toEqual({
      part: 'dedication',
      isOn: false,
      body: 'For them.',
    });
    const sections = await listSections(harness.pool, id, admin);
    expect(sections.find((section) => section.id === appendix)?.isOn).toBe(false);
  });

  it('keeps switches and texts apart when the settings are saved', async () => {
    const { id } = await dissertation();
    const jar = await signIn(harness);
    const outline = await getPage(harness, `/admin/manuscripts/${id}/outline`, jar);
    await postForm(harness, `/admin/manuscripts/${id}/parts`, jar, { _csrf: outline.csrf });
    await postForm(harness, `/admin/manuscripts/${id}`, jar, {
      _csrf: outline.csrf,
      title: 'An Invented Study',
      dedication: 'For somebody else.',
      vita: '',
    });
    const manuscript = (await findManuscriptById(harness.pool, id, admin))!;
    const parts = new Map(
      (await listParts(harness.pool, manuscript)).map((part) => [part.part, part]),
    );
    expect(parts.get('dedication')).toMatchObject({ isOn: false, body: 'For somebody else.' });
    expect(parts.get('vita')?.body).toBeNull();
    // A form that did not carry a part leaves it as it was.
    expect(parts.get('committee')?.body).toContain('Jane Roe');
  });

  it('prints one chapter with what is under it, numbered as in the whole', async () => {
    const { id, first, second, under } = await dissertation();
    const one = await assemble(id, admin, { chapterId: second });
    expect(markers(one.markdown)).toEqual(['main']);
    expect(one.markdown).toContain('name="main" number="2"');
    expect(one.markdown).not.toContain('First Chapter');
    expect(one.chapter).toEqual({ slug: 'second-chapter', title: 'Second Chapter' });

    const withSection = await assemble(id, admin, { chapterId: first });
    expect(withSection.markdown).toContain('## Under First');
    expect(withSection.sectionCount).toBe(2);
    // A section under a chapter is not one, and nor is somebody else's.
    await expect(assemble(id, admin, { chapterId: under })).rejects.toThrow('no such chapter');
    await expect(assemble(id, admin, { chapterId: 999999 })).rejects.toThrow('no such chapter');
  });

  it('keeps the sections of a chapter the audience cannot see out of the one before', async () => {
    const { id, second, appendix } = await dissertation();
    const place = async (title: string, visibility: 'public' | 'private', depth: number) => {
      const essay = await makeEssay(harness.pool, title, visibility, 'Text.');
      const role = title.startsWith('Appendix') ? 'appendix' : 'body';
      await addSection(harness.pool, id, essay.id, { depth, role });
    };
    await place('Hidden Chapter', 'private', 0);
    await place('Open Section', 'public', 1);
    await place('Appendix Hidden', 'private', 0);
    await place('Appendix Open Section', 'public', 1);

    const one = await assemble(id, ANONYMOUS, { chapterId: second });
    expect(one.markdown).toContain('Second Chapter');
    expect(one.markdown).not.toContain('Open Section');
    const without = await assemble(id, ANONYMOUS, { sectionsOff: new Set([appendix]) });
    expect(without.markdown).not.toContain('Appendix A Detail');
    expect(without.markdown).toContain('Appendix Open Section');
  });

  it('does not say whether a chapter the audience cannot see exists', async () => {
    const { id } = await dissertation();
    const hidden = await makeEssay(harness.pool, 'Hidden Chapter', 'private', 'Secret.');
    const added = await addSection(harness.pool, id, hidden.id, {});
    const chapterId = (added as { sectionId: number }).sectionId;
    await expect(assemble(id, ANONYMOUS, { chapterId })).rejects.toThrow('no such chapter');
  });

  describe('compiling', () => {
    async function build(id: number, fields: Record<string, string>) {
      const jar = await signIn(harness);
      const { csrf } = await getPage(harness, `/admin/manuscripts/${id}/outline`, jar);
      const reply = await postForm(harness, `/admin/manuscripts/${id}/build`, jar, {
        _csrf: csrf,
        audience: 'admin',
        ...fields,
      });
      const row = await queryOne<RowDataPacket & { id: number }>(
        harness.pool,
        'SELECT MAX(id) AS id FROM manuscript_build WHERE manuscript_item_id = ?',
        [id],
      );
      return { reply, jar, build: row?.id ? await findBuild(harness.pool, Number(row.id)) : null };
    }

    it('makes an editing copy with every mark, never for the public', async () => {
      const { id } = await dissertation({
        abstractMarkdown: 'One [[source-needed:aa11]] two [[come-back:bb22]].',
      });
      const refused = await build(id, { format: 'pdf-editing', audience: 'public' });
      expect(refused.reply.location).toContain('build_editing_private');
      expect(refused.build).toBeNull();

      const made = await build(id, { format: 'pdf-editing' });
      expect(made.build).toMatchObject({ format: 'pdf', layout: 'editing' });
      const text = await readFile(
        resolveStoragePath(STORAGE_ROOT, stagingKey(made.build!.id, 'document.md')),
        'utf8',
      );
      expect(text).toContain('[\\[source needed\\]]{.dsp-mark .dsp-source-needed}');
      expect(text).toContain('[\\[come back\\]]{.dsp-mark .dsp-come-back}');
      expect(text).toMatch(/running-head: "Draft, [A-Z][a-z]+ \d+, \d{4}"/);

      const manuscript = (await findManuscriptById(harness.pool, id, admin))!;
      expect(buildFilename(manuscript, made.build!)).toMatch(
        /^an-invented-study-editing-copy-\d{4}-\d{2}-\d{2}\.pdf$/,
      );
      // The rule is not only the route's.
      await expect(
        requestBuild(harness.pool, harness.config, harness.storage, manuscript, {
          format: 'pdf',
          layout: 'editing',
          audience: 'public',
          requestedBy: null,
        }),
      ).rejects.toThrow('author only');
    });

    it('records what was chosen for one file and shows it in the list', async () => {
      const { id, appendix } = await dissertation();
      const { build: made, jar } = await build(id, {
        format: 'docx',
        choosing: '1',
        part_abstract: 'on',
      });
      expect(made?.choices).toMatchObject({
        parts: ['abstract'],
        sectionsLeftOut: ['Appendix A', 'Appendix A Detail'],
        chapter: null,
      });
      const { body } = await getPage(harness, `/admin/manuscripts/${id}/outline`, jar);
      expect(body).toContain('Word file');
      expect(body).toMatch(/Without Title page, .*Appendix A/);
      // The usual choice is as it was.
      const sections = await listSections(harness.pool, id, admin);
      expect(sections.find((section) => section.id === appendix)?.isOn).toBe(true);
    });

    it('never offers one chapter as the download of the whole', async () => {
      const { id, first } = await dissertation();
      const { build: made } = await build(id, {
        format: 'pdf',
        audience: 'public',
        chapter: String(first),
      });
      expect(made?.choices?.chapter?.title).toBe('First Chapter');
      const file = await execute(
        harness.pool,
        `INSERT INTO file_object (sha256, byte_size, mime_type, original_filename, storage_key)
         VALUES (REPEAT('d', 64), 1, 'application/pdf', 'x.pdf', 'files/dd/dd/x')
         ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
        [],
      );
      await execute(
        harness.pool,
        `UPDATE manuscript_build SET state = 'succeeded', file_object_id = ? WHERE id = ?`,
        [file.insertId, made!.id],
      );
      expect(await publishBuild(harness.pool, made!.id, null)).toEqual({
        ok: false,
        reason: 'one_chapter',
      });
    });
  });

  describe('an appendix started from the records', () => {
    async function start(id: number, from: string) {
      const jar = await signIn(harness);
      const { csrf } = await getPage(harness, `/admin/manuscripts/${id}/outline`, jar);
      return postForm(harness, `/admin/manuscripts/${id}/appendix`, jar, { _csrf: csrf, from });
    }

    it('is a private piece that names people as references', async () => {
      const { id } = await dissertation();
      expect((await start(id, 'people')).location).toContain('appendix_no_records');
      expect((await start(id, 'everything')).statusCode).toBe(400);

      const person = await makeEntity(harness.pool, 'person', 'Ana Popescu', 'private', {
        familyName: 'Popescu',
        birthDate: '1901',
        occupation: 'Editor',
      });
      await makeEntity(harness.pool, 'person', 'Odd [Name]', 'private');
      expect((await start(id, 'people')).location).toContain('appendix_started');

      const last = (await listSections(harness.pool, id, admin)).at(-1)!;
      expect(last).toMatchObject({ title: 'Key Figures', role: 'appendix', visibility: 'private' });
      const essay = (await findEssayById(harness.pool, last.itemId, admin))!;
      expect(essay.bodyMarkdown).toContain(
        '- **[[person:ana-popescu|Ana Popescu]]** (1901–): Editor',
      );
      expect(essay.bodyMarkdown).toContain('[[person:odd-name]]');
      const mention = await queryOne<RowDataPacket>(
        harness.pool,
        'SELECT 1 AS found FROM mention WHERE to_item_id = ?',
        [person],
      );
      expect(mention).not.toBeNull();
      // Its details are the author's words now, so the piece says so to them.
      const [mark] = await listOpenMarks(harness.pool, admin);
      expect(mark).toMatchObject({ itemId: last.itemId, kind: 'come-back' });
      expect(mark!.note).toContain('still private (2)');
      expect(mark!.note).toContain('Ana Popescu');
      expect((await assemble(id, ANONYMOUS)).markdown).not.toContain('Key Figures');
    });

    it('lists events in order with their places', async () => {
      const { id } = await dissertation();
      await makeSource(harness.pool, 'A Source', 'private');
      const event = (title: string, startDate: string, bodyMarkdown = '') =>
        makeEntity(harness.pool, 'event', title, 'private', {
          startDate,
          startPrecision: 'day',
          bodyMarkdown,
        });
      await event('Second Event', '1989-12-20');
      await event('First Event', '1989-12-16', 'It began.[[cite:a-source|4]] Then more.');
      await start(id, 'chronology');
      const last = (await listSections(harness.pool, id, admin)).at(-1)!;
      const { bodyMarkdown } = (await findEssayById(harness.pool, last.itemId, admin))!;
      expect(bodyMarkdown.split('\n')).toHaveLength(2);
      expect(bodyMarkdown).toMatch(/1989.*First Event[^]*1989.*Second Event/);
      expect(bodyMarkdown.split('\n')[0]).toContain('[[cite:a-source|4]]');
      // A citation withholds itself, so only the two events are warned about.
      const [mark] = await listOpenMarks(harness.pool, admin);
      expect(mark!.note).toContain('still private (2)');
    });
  });
});
