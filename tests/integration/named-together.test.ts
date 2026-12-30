/**
 * Items named in the same paragraph, against a real database.
 *
 * What is pinned: a pair counts only when both mentions are in one paragraph
 * of one text; the citing text and both items are filtered for the viewer, so
 * a private chapter, or a private person beside a public one, contributes
 * nothing to a visitor; the drawing's lines join items already on it and add
 * none; and only an administrator is sent those lines at all.
 *
 * Requires MySQL. Without one the suite skips rather than fails; check the
 * output before believing a green run covered this.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cookieHeader,
  createHarness,
  databaseAvailable,
  signIn,
  truncateContent,
  type Harness,
} from './helpers.js';
import { makeEntity, makeEssay } from './fixtures.js';
import { createRelationship, listPredicates } from '../../src/content/relationships.js';
import { listOftenNamedWith, namedTogetherAmong } from '../../src/content/named-together.js';
import { ANONYMOUS, adminViewer, type Viewer } from '../../src/content/visibility.js';
import type { DescribedGraph } from '../../src/content/graph-details.js';

const available = await databaseAvailable();

describe.skipIf(!available)('named together', () => {
  let harness: Harness;
  let admin: Viewer;
  let associatedWith: number;

  beforeAll(async () => {
    harness = await createHarness();
    admin = adminViewer(harness.userId);
    const predicates = await listPredicates(harness.pool);
    associatedWith = predicates.find((item) => item.code === 'associated_with')!.id;
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  it('counts paragraphs and texts that name both, and points at them', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    await makeEssay(
      harness.pool,
      'Cable One',
      'public',
      '[[person:an-officer]] met [[person:a-leader]].\n\nNothing else.\n\n' +
        'Later [[person:a-leader]] wrote to [[person:an-officer]].',
    );
    await makeEssay(
      harness.pool,
      'Cable Two',
      'public',
      'Again [[person:an-officer]] and [[person:a-leader]].',
    );

    const list = await listOftenNamedWith(harness.pool, officer, ANONYMOUS);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      title: 'A Leader',
      slug: 'a-leader',
      paragraphs: 3,
      texts: 2,
      recorded: false,
    });
    expect(list[0]!.examples.map((example) => example.href)).toEqual([
      '/essays/cable-one#p1',
      '/essays/cable-one#p3',
      '/essays/cable-two#p1',
    ]);
  });

  it('does not count two items named in different paragraphs', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    await makeEssay(
      harness.pool,
      'Apart',
      'public',
      'First [[person:an-officer]].\n\nThen [[person:a-leader]].',
    );
    expect(await listOftenNamedWith(harness.pool, officer, admin)).toEqual([]);
  });

  it('says when a relationship is already recorded, as the viewer may see it', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    const leader = await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    await makeEssay(harness.pool, 'Both', 'public', '[[person:an-officer]], [[person:a-leader]].');
    await createRelationship(harness.pool, {
      fromItemId: officer,
      toItemId: leader,
      predicateId: associatedWith,
      note: '',
      visibility: 'private',
    });

    expect((await listOftenNamedWith(harness.pool, officer, admin))[0]!.recorded).toBe(true);
    // A private relationship is not one a visitor can be told about.
    expect((await listOftenNamedWith(harness.pool, officer, ANONYMOUS))[0]!.recorded).toBe(false);
  });

  it('counts nothing from a private text for a visitor', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    const leader = await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    await makeEssay(
      harness.pool,
      'Unpublished Chapter',
      'private',
      '[[person:an-officer]] and [[person:a-leader]].',
    );

    expect(await listOftenNamedWith(harness.pool, officer, ANONYMOUS)).toEqual([]);
    expect(await namedTogetherAmong(harness.pool, [officer, leader], ANONYMOUS)).toEqual([]);
    expect(await listOftenNamedWith(harness.pool, officer, admin)).toHaveLength(1);
    expect(await namedTogetherAmong(harness.pool, [officer, leader], admin)).toEqual([
      { a: Math.min(officer, leader), b: Math.max(officer, leader), paragraphs: 1, texts: 1 },
    ]);
  });

  it('never lists a private item beside a public one for a visitor', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    await makeEntity(harness.pool, 'person', 'Secret Informant', 'private');
    await makeEssay(
      harness.pool,
      'Open Chapter',
      'public',
      '[[person:an-officer|The officer]] and [[person:secret-informant|a source]].',
    );

    const visitor = await listOftenNamedWith(harness.pool, officer, ANONYMOUS);
    expect(visitor).toEqual([]);
    expect(JSON.stringify(visitor)).not.toContain('Secret');
    expect(await listOftenNamedWith(harness.pool, officer, admin)).toHaveLength(1);
  });

  it('counts a biography or a transcription as a text, but never writing as an item', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    await makeEssay(harness.pool, 'Named Chapter', 'public', 'Nothing here.');
    await makeEntity(harness.pool, 'person', 'A Diplomat', 'public', {
      biography: 'Knew [[person:an-officer]], [[person:a-leader]] and [[essay:named-chapter]].',
    });

    const list = await listOftenNamedWith(harness.pool, officer, admin);
    expect(list.map((item) => item.title)).toEqual(['A Leader']);
    expect(list[0]!.examples[0]!.href).toBe('/people/a-diplomat#p1');
  });

  describe('on the drawing and the editor', () => {
    async function seed(): Promise<void> {
      const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
      const leader = await makeEntity(harness.pool, 'person', 'A Leader', 'public');
      await makeEntity(harness.pool, 'person', 'Off The Graph', 'public');
      await createRelationship(harness.pool, {
        fromItemId: officer,
        toItemId: leader,
        predicateId: associatedWith,
        note: '',
        visibility: 'public',
      });
      // Writing is switched off on the drawing, so this essay is not drawn,
      // and "Off The Graph" is not reached by the walk at all.
      await makeEssay(
        harness.pool,
        'A Cable',
        'public',
        '[[person:an-officer]], [[person:a-leader]] and [[person:off-the-graph]].',
      );
    }

    it('sends lines between drawn items to an administrator, and adds no item', async () => {
      await seed();
      const jar = await signIn(harness);
      const response = await harness.app.inject({
        method: 'GET',
        url: '/graph/people/an-officer.json',
        headers: { cookie: cookieHeader(jar) },
      });
      expect(response.statusCode).toBe(200);
      const graph = response.json<DescribedGraph>();
      const together = graph.edges.filter((edge) => edge.relation === 'together');
      const titles = new Map(graph.nodes.map((node) => [node.id, node.title]));
      expect(
        together.map((edge) => [titles.get(edge.source), titles.get(edge.target)].sort()),
      ).toContainEqual(['A Leader', 'An Officer']);
      for (const edge of together) {
        expect(titles.has(edge.source) && titles.has(edge.target)).toBe(true);
      }
    });

    it('sends a visitor no such lines', async () => {
      await seed();
      const response = await harness.app.inject({
        method: 'GET',
        url: '/graph/people/an-officer.json',
      });
      expect(response.statusCode).toBe(200);
      const graph = response.json<DescribedGraph>();
      expect(graph.edges.some((edge) => edge.relation === 'together')).toBe(false);
    });

    it('lists "Often named with" in the editor, with the gap marked', async () => {
      await seed();
      const [row] = (await harness.pool.query(
        "SELECT id FROM content_item WHERE slug = 'an-officer'",
      )) as unknown as [{ id: number }[]];
      const jar = await signIn(harness);
      const page = await harness.app.inject({
        method: 'GET',
        url: `/admin/people/${String(row[0]!.id)}/edit`,
        headers: { cookie: cookieHeader(jar) },
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('Often named with');
      expect(page.body).toContain('Off The Graph');
      expect(page.body).toContain('Nothing recorded');
      expect(page.body).toContain('to=person%3Aoff-the-graph');
    });
  });
});
