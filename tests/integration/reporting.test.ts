/**
 * Who reported to whom, against a real database.
 *
 * Pinned: a private record is not counted for a visitor; a spelling grouped
 * under a private organization shows as printed to a visitor rather than
 * naming it; the page is behind the admin guard and refuses a grouping under
 * something that is not an organization; and the record itself is never
 * rewritten by grouping.
 *
 * Requires MySQL. Without one the suite skips rather than fails; check the
 * output before believing a green run covered this.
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
import { makeEntity, sourceInput } from './fixtures.js';
import { createSource } from '../../src/content/sources.js';
import { emptyGovernmentInput } from '../../src/content/government-records.js';
import {
  buildReportingFlows,
  listPartyAliases,
  listReportingDocuments,
  setPartyAlias,
} from '../../src/content/reporting.js';
import { queryRows } from '../../src/db/pool.js';
import type { RowDataPacket } from 'mysql2/promise';
import {
  ANONYMOUS,
  adminViewer,
  type Viewer,
  type Visibility,
} from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('reporting flows', () => {
  let harness: Harness;
  let admin: Viewer;

  async function cable(
    title: string,
    issued: string,
    fromParty: string,
    toParty: string,
    visibility: Visibility = 'public',
  ): Promise<number> {
    return createSource(
      harness.pool,
      sourceInput({
        title,
        cslType: 'report',
        issued,
        visibility,
        government: { ...emptyGovernmentInput(), fromParty, toParty, cableNumber: title },
      }),
    );
  }

  beforeAll(async () => {
    harness = await createHarness();
    admin = adminViewer(harness.userId);
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  it('reads the date and parties of each record, and only those the viewer may see', async () => {
    await cable('89BUCHAREST1', '1989-12-17', 'AMEMBASSY BUCHAREST', 'SECSTATE WASHDC');
    await cable('89BUCHAREST2', '1989-12', 'AMEMBASSY BUCHAREST', 'SECSTATE WASHDC', 'private');
    // A book with no government record is not a document of this kind.
    await createSource(harness.pool, sourceInput({ title: 'A Book' }));

    const visitor = await listReportingDocuments(harness.pool, ANONYMOUS);
    expect(visitor.map((document) => document.title)).toEqual(['89BUCHAREST1']);
    expect(visitor[0]).toMatchObject({ date: '1989-12-17', precision: 'day' });

    const operator = await listReportingDocuments(harness.pool, admin);
    expect(operator.map((document) => [document.title, document.precision])).toEqual([
      ['89BUCHAREST1', 'day'],
      ['89BUCHAREST2', 'month'],
    ]);
  });

  it('does not name a private organization a spelling is grouped under', async () => {
    const embassy = await makeEntity(harness.pool, 'organization', 'Secret Station', 'private');
    expect(await setPartyAlias(harness.pool, 'amembassy  bucharest', embassy)).toBe(true);
    await cable('89BUCHAREST1', '1989-12-17', 'AMEMBASSY BUCHAREST', 'SECSTATE WASHDC');

    const visitorAliases = await listPartyAliases(harness.pool, ANONYMOUS);
    expect(visitorAliases).toEqual([]);
    const visitor = buildReportingFlows(
      await listReportingDocuments(harness.pool, ANONYMOUS),
      visitorAliases,
    );
    expect(visitor.channels[0]?.from.label).toBe('AMEMBASSY BUCHAREST');
    expect(JSON.stringify(visitor)).not.toContain('Secret');

    const operator = buildReportingFlows(
      await listReportingDocuments(harness.pool, admin),
      await listPartyAliases(harness.pool, admin),
    );
    expect(operator.channels[0]?.from.label).toBe('Secret Station');
  });

  it('refuses to group a spelling under anything but an organization', async () => {
    const person = await makeEntity(harness.pool, 'person', 'Somebody', 'public');
    expect(await setPartyAlias(harness.pool, 'AMEMBASSY BUCHAREST', person)).toBe(false);
    expect(await setPartyAlias(harness.pool, '   ', person)).toBe(false);
  });

  describe('the page', () => {
    it('is behind the admin guard', async () => {
      const response = await harness.app.inject({ method: 'GET', url: '/admin/reporting' });
      expect(response.statusCode).toBe(302);
    });

    it('groups a spelling from the page and leaves the record as printed', async () => {
      const embassy = await makeEntity(
        harness.pool,
        'organization',
        'US Embassy Bucharest',
        'private',
      );
      const id = await cable(
        '89BUCHAREST1',
        '1989-12-17',
        'AmEmbassy Bucharest',
        'SECSTATE WASHDC',
      );

      const jar = await signIn(harness);
      const before = await getPage(harness, '/admin/reporting?before=1989-12-16', jar);
      expect(before.statusCode).toBe(200);
      expect(before.body).toContain('AMEMBASSY BUCHAREST');
      expect(before.body).toContain('Before 1989-12-16');
      expect(before.body).toContain('17 December 1989');
      expect(before.body).toContain('noindex');

      const saved = await postForm(harness, '/admin/reporting/aliases', jar, {
        _csrf: before.csrf,
        spelling: 'AMEMBASSY BUCHAREST',
        organizationId: String(embassy),
        returnTo: '/admin/reporting?before=1989-12-16',
      });
      expect(saved.statusCode).toBe(302);
      expect(saved.location).toBe('/admin/reporting?before=1989-12-16&msg=party_alias_saved');

      const after = await getPage(harness, '/admin/reporting', jar);
      expect(after.body).toContain('US Embassy Bucharest');

      const [row] = await queryRows<RowDataPacket & { from_party: string }>(
        harness.pool,
        'SELECT from_party FROM source_government_record WHERE content_item_id = ?',
        [id],
      );
      expect(row?.from_party).toBe('AmEmbassy Bucharest');
    });

    it('never sends the browser anywhere but this page afterwards', async () => {
      const embassy = await makeEntity(harness.pool, 'organization', 'An Embassy', 'private');
      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/reporting', jar);
      const saved = await postForm(harness, '/admin/reporting/aliases', jar, {
        _csrf: page.csrf,
        spelling: 'X',
        organizationId: String(embassy),
        returnTo: 'https://example.com/',
      });
      expect(saved.location).toBe('/admin/reporting?msg=party_alias_saved');
    });

    it('refuses a form without its token', async () => {
      const jar = await signIn(harness);
      const response = await postForm(harness, '/admin/reporting/aliases', jar, {
        spelling: 'X',
        organizationId: '1',
      });
      expect(response.statusCode).toBe(403);
    });
  });
});
