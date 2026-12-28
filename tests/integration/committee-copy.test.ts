/**
 * The copy for the committee, and what the university asks of it.
 */
import { rm } from 'node:fs/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { makeEssay, makeManuscript } from './fixtures.js';
import { queryRows } from '../../src/db/pool.js';
import {
  buildFilename,
  buildLabel,
  listBuilds,
  publishBuild,
  requestBuild,
  type BuildRecord,
} from '../../src/content/builds.js';
import {
  DEFAULT_COMMITTEE_FORMAT,
  findCommitteeSettings,
  readCommitteeFormat,
} from '../../src/content/committee-format.js';
import { addSection, findManuscriptById } from '../../src/content/manuscripts.js';
import { adminViewer } from '../../src/content/visibility.js';

const STORAGE_ROOT = '/tmp/dissertation-committee-test-files';
const available = await databaseAvailable();
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('invented')]);

describe.skipIf(!available)('the committee copy', () => {
  let harness: Harness;
  let admin: Map<string, string>;
  let manuscript: number;
  let url: string;

  beforeAll(async () => {
    harness = await createHarness({ STORAGE_ROOT });
  });

  afterAll(async () => {
    await harness?.close();
    await rm(STORAGE_ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
    manuscript = await makeManuscript(harness.pool, 'Dissertation', 'public');
    url = `/admin/manuscripts/${manuscript}`;
  });

  async function place(body: string): Promise<void> {
    const { id } = await makeEssay(harness.pool, `Piece ${body.length}`, 'private', body);
    await addSection(harness.pool, manuscript, id, { depth: 0, role: 'body' });
  }

  async function post(path: string, fields: Record<string, string>) {
    const { csrf } = await getPage(harness, `${url}/check`, admin);
    return postForm(harness, `${url}${path}`, admin, { _csrf: csrf, ...fields });
  }

  async function uploadTemplate(filename: string, contents: Buffer) {
    const { csrf } = await getPage(harness, `${url}/university`, admin);
    const boundary = 'x-test-boundary';
    return harness.app.inject({
      method: 'POST',
      url: `${url}/university/template`,
      headers: {
        cookie: cookieHeader(admin),
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${csrf}\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`,
        ),
        contents,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
  }

  const builds = (): Promise<BuildRecord[]> => listBuilds(harness.pool, manuscript);

  it('is not made while a source is needed, and says how many places need one', async () => {
    await place('A claim [[source-needed:aaaa1111]].');
    const refused = await post('/committee-copy', { format: 'pdf' });
    expect(refused.location).toBe(`${url}/check?msg=committee_source_needed`);
    expect(await builds()).toEqual([]);
    const jobs = await queryRows<RowDataPacket>(
      harness.pool,
      `SELECT id FROM job WHERE kind = 'manuscript.compile'`,
    );
    expect(jobs).toEqual([]);

    const page = await getPage(harness, `${url}/check`, admin);
    expect(page.body).toContain('1 still does');
    expect(page.body).not.toContain('Make the PDF');
  });

  it('is made to the settings of its day, private pieces included', async () => {
    await place('Text [[come-back:aaaa1111]].');
    await post('/university', {
      lineSpacing: 'one_and_a_half',
      pageNumbers: 'top_right',
      margin_top: '1',
      margin_right: '1',
      margin_bottom: '1.25',
      margin_left: '1.5',
      required_abstract: 'on',
    });
    expect((await post('/committee-copy', { format: 'docx' })).location).toBe(
      `${url}/outline?msg=committee_copy_queued#compile`,
    );
    // Changed afterwards: a file already asked for does not change with it.
    await post('/university', {
      lineSpacing: 'single',
      pageNumbers: 'top_right',
      margin_top: '1',
      margin_right: '1',
      margin_bottom: '1',
      margin_left: '1',
    });

    const [build] = await builds();
    expect(build).toMatchObject({ layout: 'committee', format: 'docx', audience: 'admin' });
    expect(build!.sectionCount).toBe(1);
    expect(build!.choices!.page).toEqual({
      lineSpacing: 'one_and_a_half',
      margins: { top: 1, right: 1, bottom: 1.25, left: 1.5 },
      pageNumbers: 'top_right',
    });
    expect(buildLabel(build!)).toBe('Word file, committee copy');
    const record = (await findManuscriptById(
      harness.pool,
      manuscript,
      adminViewer(harness.userId),
    ))!;
    expect(buildFilename(record, build!)).toMatch(
      /^dissertation-committee-copy-\d{4}-\d\d-\d\d\.docx$/,
    );

    await harness.pool.query(`UPDATE manuscript_build SET state = 'succeeded'`);
    expect((await publishBuild(harness.pool, build!.id, null)).ok).toBe(false);
  });

  it('is a PDF or a Word file, and only for its author', async () => {
    await place('Text.');
    const record = (await findManuscriptById(
      harness.pool,
      manuscript,
      adminViewer(harness.userId),
    ))!;
    for (const options of [
      { format: 'html', audience: 'admin' },
      { format: 'pdf', audience: 'public' },
    ] as const) {
      await expect(
        requestBuild(harness.pool, harness.config, harness.storage, record, {
          ...options,
          layout: 'committee',
          requestedBy: null,
        }),
      ).rejects.toThrow(TypeError);
    }
    expect((await post('/committee-copy', { format: 'html' })).statusCode).toBe(400);
    // The ordinary form does not make one, so the check is not passed by.
    expect((await post('/build', { format: 'pdf-committee', audience: 'admin' })).statusCode).toBe(
      400,
    );
    for (const path of ['/university', '/check']) {
      expect((await getPage(harness, `${url}${path}`, new Map())).statusCode).not.toBe(200);
    }
  });

  it('warns about a part the university requires', async () => {
    await place('Text.');
    await harness.pool.query(
      `INSERT INTO manuscript_part (manuscript_item_id, part, is_on) VALUES (?, 'contents', 0)`,
      [manuscript],
    );
    const { body } = await getPage(harness, `${url}/check`, admin);
    expect(body).toMatch(/Universities usually require[^<]*Contents \(switched off\)/);
    expect(body).toMatch(/Universities usually require[^<]*Abstract \(nothing written yet\)/);
    expect(body).toContain('is not filled in yet');
    expect(body).toContain('Make the PDF');
  });

  it('refuses a margin that cannot be right, and keeps what was typed', async () => {
    const refused = await post('/university', {
      lineSpacing: 'single',
      pageNumbers: 'top_right',
      margin_top: '1',
      margin_right: '1',
      margin_bottom: '1',
      margin_left: '9',
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain('The left margin has to be between');
    expect(refused.body).toMatch(/value="single" selected/);
    expect((await findCommitteeSettings(harness.pool, manuscript)).isSet).toBe(false);
  });

  describe('the Word template', () => {
    it('is followed by the author’s Word files and by no public one', async () => {
      await place('Text.');
      expect((await uploadTemplate('Thesis Template.dotx', ZIP)).headers.location).toContain(
        'word_template_saved',
      );
      const { template } = await findCommitteeSettings(harness.pool, manuscript);
      expect(template?.filename).toBe('Thesis Template.dotx');
      // Nothing owns the file, so its address answers nobody.
      expect(
        (await getPage(harness, `/files/${template!.fileId}/original`, new Map())).statusCode,
      ).toBe(404);

      await post('/committee-copy', { format: 'docx' });
      await post('/build', { format: 'docx', audience: 'admin' });
      await post('/build', { format: 'docx', audience: 'public' });
      await post('/committee-copy', { format: 'pdf' });
      const used = (await builds())
        .map((build) => [build.format, build.audience, build.choices!.wordTemplateFileId])
        .reverse();
      expect(used).toEqual([
        ['docx', 'admin', template!.fileId],
        ['docx', 'admin', template!.fileId],
        ['docx', 'public', undefined],
        ['pdf', 'admin', undefined],
      ]);

      await post('/university/template/remove', {});
      expect((await findCommitteeSettings(harness.pool, manuscript)).template).toBeNull();
    });

    it.each([
      ['macros.dotm', ZIP],
      ['old.doc', ZIP],
      ['not-word.docx', Buffer.from('plain text')],
    ])('refuses %s', async (filename, contents) => {
      expect((await uploadTemplate(filename, contents)).statusCode).toBe(400);
      expect((await findCommitteeSettings(harness.pool, manuscript)).template).toBeNull();
    });
  });
});

describe('reading the settings', () => {
  it('falls back to the default for anything it does not know', () => {
    const { format, errors } = readCommitteeFormat({
      lineSpacing: 'triple',
      pageNumbers: '\\input{x}',
      margins: { top: '1', right: 1, bottom: 'x', left: 1 },
      requiredParts: ['vita', 'nonsense', 'abstract'],
    });
    expect(format).toEqual({ ...DEFAULT_COMMITTEE_FORMAT, requiredParts: ['abstract', 'vita'] });
    expect(errors).toHaveLength(1);
  });
});
