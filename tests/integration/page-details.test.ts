/**
 * Small things a page says about itself, which only show when it is rendered:
 * an empty listing, the side menu, and a heading with nothing under it.
 */
import { describe, expect, it, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  createHarness,
  databaseAvailable,
  getPage,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeArtifact, makeEntity, makeEssay } from './fixtures.js';

const available = await databaseAvailable();

describe.skipIf(!available)('page details', () => {
  let harness: Harness;
  let admin: Map<string, string>;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
    admin = await signIn(harness);
  });

  it.each([
    ['/admin/sources', 'No sources yet.', 'No sources match.'],
    ['/admin/essays', 'No essays yet.', 'No essays match.'],
    ['/admin/artifacts', 'No artifacts yet.', 'No artifacts match.'],
    ['/admin/people', 'Nothing here yet.', 'Nothing matches.'],
  ])('tells an empty %s from a search that found nothing', async (url, empty, noMatch) => {
    const all = await getPage(harness, url, admin);
    expect(all.body).toContain(empty);
    expect(all.body).not.toContain(noMatch);

    for (const query of ['?q=zzz', '?visibility=public']) {
      const filtered = await getPage(harness, url + query, admin);
      expect(filtered.body, query).toContain(noMatch);
      expect(filtered.body, query).not.toContain(empty);
    }
  });

  it('keeps the side menu on the vocabulary page', async () => {
    const page = await getPage(harness, '/admin/vocabulary', admin);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('class="admin-body"');
    expect(page.body).toContain('href="/admin/security"');
  });

  it('leads a visitor from the menu to the published organizations', async () => {
    await makeEntity(harness.pool, 'organization', 'A public ministry', 'public');
    await makeEntity(harness.pool, 'organization', 'A private bureau', 'private');

    const home = await getPage(harness, '/', new Map());
    expect(home.body).toContain('<a href="/organizations">Organizations</a>');

    const list = await getPage(harness, '/organizations', new Map());
    expect(list.statusCode).toBe(200);
    expect(list.body).toContain('<a href="/organizations" aria-current="page">');
    expect(list.body).toContain('href="/organizations/a-public-ministry"');
    expect(list.body).not.toContain('A private bureau');
    expect(list.body).not.toContain('a-private-bureau');

    const page = await getPage(harness, '/organizations/a-public-ministry', new Map());
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('A public ministry');
    const hidden = await getPage(harness, '/organizations/a-private-bureau', new Map());
    expect(hidden.statusCode).toBe(404);
  });

  it('prints the provenance heading only over a provenance', async () => {
    await makeArtifact(harness.pool, 'A bare photograph', 'public');
    const bare = await getPage(harness, '/artifacts/a-bare-photograph', admin);
    expect(bare.statusCode).toBe(200);
    expect(bare.body).not.toContain('<h2>Provenance</h2>');

    await makeArtifact(harness.pool, 'A kept photograph', 'public', {
      repositoryName: 'An invented archive',
    });
    const kept = await getPage(harness, '/artifacts/a-kept-photograph', admin);
    expect(kept.body).toContain('<h2>Provenance</h2>');
    expect(kept.body).toContain('An invented archive');
  });

  it('gives every paragraph the number a reviewer is asked for', async () => {
    // The stylesheet counts these blocks to print the number beside each one,
    // so the count has to agree with the ids a comment is anchored to.
    await makeEssay(
      harness.pool,
      'A chapter',
      'public',
      'One.\n\n> Two.\n\n## Three\n\n- four\n- four\n\n| a | b |\n| - | - |\n| 5 | 5 |\n\n```\nsix\n```\n\nSeven.',
    );
    const page = await getPage(harness, '/essays/a-chapter', admin);
    const ids = [...page.body.matchAll(/ id="p(\d+)"/g)].map((match) => Number(match[1]));
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // The one id that is not on the block itself. The stylesheet has a rule for it.
    expect(page.body).toContain('<pre><code id="p6">');
  });

  describe("what a reader sees of the author's working state", () => {
    it('leaves empty sections off a public page, and keeps them for the author', async () => {
      await makeEntity(harness.pool, 'person', 'Ion Iliescu', 'public');
      const visitor = await getPage(harness, '/people/ion-iliescu', new Map());
      expect(visitor.statusCode).toBe(200);
      expect(visitor.body).not.toContain('Roles and relationships');
      expect(visitor.body).not.toContain('Mentioned in');
      expect(visitor.body).not.toContain('No connected events recorded yet.');
      expect(visitor.body).not.toContain('id="connections"');

      // A year keeps the section, so that an empty one can be left again.
      const year = await getPage(harness, '/people/ion-iliescu?year=1989', new Map());
      expect(year.body).toContain('id="connections"');
      expect(year.body).toContain('>Clear</a>');

      const author = await getPage(harness, '/people/ion-iliescu', admin);
      expect(author.body).toContain('Roles and relationships');
      expect(author.body).toContain('Mentioned in');
      expect(author.body).toContain('id="connections"');
    });

    it('prints a recorded date in words and keeps free text as typed', async () => {
      await makeEntity(harness.pool, 'person', 'Nicolae Ceaușescu', 'public', {
        givenName: 'Nicolae',
        familyName: 'Ceaușescu',
        birthDate: '1918-01-26',
        deathDate: 'c. 1989',
      });
      const page = await getPage(harness, '/people/nicolae-ceausescu', new Map());
      expect(page.body).toContain('26 January 1918');
      expect(page.body).not.toContain('1918-01-26');
      expect(page.body).toContain('c. 1989');
      // The name repeats the heading, so it is not printed again.
      expect(page.body).not.toMatch(/<dt>Name<\/dt>/);
    });

    it("shows an essay's status to its author only", async () => {
      await makeEssay(harness.pool, 'A public draft', 'public', 'Some words.', {
        summary: 'What the chapter argues.',
      });
      const visitor = await getPage(harness, '/essays/a-public-draft', new Map());
      expect(visitor.body).toContain('What the chapter argues.');
      expect(visitor.body).not.toContain('· draft');

      const author = await getPage(harness, '/essays/a-public-draft', admin);
      expect(author.body).toContain('· draft');
    });

    it('puts no visibility badge on the public timeline for a visitor', async () => {
      await makeEntity(harness.pool, 'event', 'Founding of the front', 'public', {
        startDate: '1989-12-22',
        datePrecision: 'day',
      });
      const visitor = await getPage(harness, '/timeline', new Map());
      expect(visitor.body).toContain('Founding of the front');
      expect(visitor.body).not.toContain('badge-public');

      const author = await getPage(harness, '/timeline', admin);
      expect(author.body).toContain('badge-public');
    });

    it('puts the timeline filters in a panel a phone can fold, open by default', async () => {
      await makeEntity(harness.pool, 'event', 'Founding of the front', 'public', {
        startDate: '1989-12-22',
        datePrecision: 'day',
      });
      const plain = await getPage(harness, '/timeline', new Map());
      // Open in the markup, so without the script every filter is on the page.
      expect(plain.body).toMatch(/<details class="filter-panel" open>/);
      expect(plain.body).toContain('js/filters');
      // The drawing is wider than a phone; the hint says it scrolls.
      expect(plain.body).toContain('Scroll sideways to see the whole band');

      // A filter in use keeps the panel open on a phone too.
      const filtered = await getPage(harness, '/timeline?q=front', new Map());
      expect(filtered.body).toMatch(/<details class="filter-panel" open data-filtered>/);
      expect(filtered.body).toContain('Filter (in use)');
    });
  });
});
