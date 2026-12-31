/**
 * "How are these two connected?" against a real database.
 *
 * The property that matters most is the graph's own: a private item, or a
 * private relationship, is never traversed *through*. A route that exists only
 * by way of one is not found, and nothing on the result says that it was
 * looked past. The rest pins what makes a route honest to read: writing is
 * never a waypoint, mentions rank below recorded relationships, and a date is
 * compared with the cutoff only to the precision it was recorded at.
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
import {
  createRelationship,
  listPredicates,
  type PeriodPrecision,
  type Predicate,
} from '../../src/content/relationships.js';
import {
  findConnectionEnd,
  findConnections,
  type ConnectionEnd,
} from '../../src/content/connections.js';
import {
  ANONYMOUS,
  adminViewer,
  type Viewer,
  type Visibility,
} from '../../src/content/visibility.js';

const available = await databaseAvailable();

describe.skipIf(!available)('connections between two items', () => {
  let harness: Harness;
  let admin: Viewer;
  let predicates: Predicate[];

  const predicate = (code: string): number => predicates.find((item) => item.code === code)!.id;

  async function relate(
    from: number,
    to: number,
    code: string,
    options: {
      visibility?: Visibility;
      startDate?: string;
      endDate?: string;
      precision?: PeriodPrecision;
      roleTitle?: string;
    } = {},
  ): Promise<void> {
    const outcome = await createRelationship(harness.pool, {
      fromItemId: from,
      toItemId: to,
      predicateId: predicate(code),
      roleTitle: options.roleTitle ?? null,
      startDate: options.startDate ?? null,
      endDate: options.endDate ?? null,
      datePrecision: options.precision ?? 'unknown',
      note: '',
      visibility: options.visibility ?? 'public',
    });
    expect(outcome.ok).toBe(true);
  }

  async function end(kind: string, slug: string, viewer: Viewer = admin): Promise<ConnectionEnd> {
    const found = await findConnectionEnd(harness.pool, { kind, slug }, viewer);
    expect(found).not.toBeNull();
    return found!;
  }

  beforeAll(async () => {
    harness = await createHarness();
    admin = adminViewer(harness.userId);
    predicates = await listPredicates(harness.pool);
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  it('finds two people joined through an organization', async () => {
    const first = await makeEntity(harness.pool, 'person', 'First Member', 'public');
    const second = await makeEntity(harness.pool, 'person', 'Second Member', 'public');
    const front = await makeEntity(harness.pool, 'organization', 'The Front', 'public');
    await relate(first, front, 'member_of');
    await relate(second, front, 'member_of');

    const result = await findConnections(
      harness.pool,
      await end('person', 'first-member'),
      await end('person', 'second-member'),
      ANONYMOUS,
    );

    expect(result.length).toBe(2);
    expect(result.routes).toHaveLength(1);
    const route = result.routes[0]!;
    expect(route.items.map((item) => item.title)).toEqual([
      'First Member',
      'The Front',
      'Second Member',
    ]);
    expect(route.mentionOnly).toBe(0);
    expect(route.steps.every((step) => step.recorded)).toBe(true);
    // Each piece of evidence names both of its ends, in the recorded direction.
    expect(route.steps[1]!.evidence[0]!.from.title).toBe('Second Member');
    expect(route.steps[1]!.evidence[0]!.to.title).toBe('The Front');
  });

  it('never routes a visitor through a private item, and says nothing of it', async () => {
    const first = await makeEntity(harness.pool, 'person', 'Public One', 'public');
    const second = await makeEntity(harness.pool, 'person', 'Public Two', 'public');
    const hidden = await makeEntity(harness.pool, 'person', 'Hidden Middle', 'private');
    await relate(first, hidden, 'associated_with');
    await relate(hidden, second, 'associated_with');

    const from = await end('person', 'public-one', ANONYMOUS);
    const to = await end('person', 'public-two', ANONYMOUS);

    const visitor = await findConnections(harness.pool, from, to, ANONYMOUS);
    expect(visitor.length).toBeNull();
    expect(visitor.routes).toEqual([]);
    expect(visitor.truncated).toBe(false);
    expect(JSON.stringify(visitor)).not.toContain('Hidden');

    const operator = await findConnections(harness.pool, from, to, admin);
    expect(operator.length).toBe(2);
    expect(operator.routes[0]!.items.map((item) => item.title)).toContain('Hidden Middle');
  });

  it('never routes a visitor along a private relationship', async () => {
    const first = await makeEntity(harness.pool, 'person', 'Public One', 'public');
    const second = await makeEntity(harness.pool, 'person', 'Public Two', 'public');
    await relate(first, second, 'associated_with', { visibility: 'private' });

    const from = await end('person', 'public-one');
    const to = await end('person', 'public-two');
    expect((await findConnections(harness.pool, from, to, ANONYMOUS)).length).toBeNull();
    expect((await findConnections(harness.pool, from, to, admin)).length).toBe(1);
  });

  it('does not treat a private item as an end for a visitor', async () => {
    await makeEntity(harness.pool, 'person', 'Hidden End', 'private');
    expect(
      await findConnectionEnd(harness.pool, { kind: 'person', slug: 'hidden-end' }, ANONYMOUS),
    ).toBeNull();
  });

  it('never uses a piece of writing as a step in the middle', async () => {
    await makeEntity(harness.pool, 'person', 'Named Once', 'public');
    await makeEntity(harness.pool, 'person', 'Named Too', 'public');
    await makeEssay(
      harness.pool,
      'A Chapter',
      'public',
      'Both [[person:named-once]] and [[person:named-too]] appear here.',
    );

    const result = await findConnections(
      harness.pool,
      await end('person', 'named-once'),
      await end('person', 'named-too'),
      admin,
    );
    expect(result.length).toBeNull();

    // As an end it is fine: the chapter does name the person.
    const fromChapter = await findConnections(
      harness.pool,
      await end('essay', 'a-chapter'),
      await end('person', 'named-once'),
      admin,
    );
    expect(fromChapter.length).toBe(1);
    expect(fromChapter.routes[0]!.mentionOnly).toBe(1);
  });

  it('marks a step that rests on a mention, and leaves it out when asked', async () => {
    await makeEntity(harness.pool, 'person', 'Mentioned Person', 'public');
    await makeEntity(harness.pool, 'person', 'Biographer Subject', 'public', {
      biography: 'Met [[person:mentioned-person]] in Bucharest.',
    });

    const from = await end('person', 'biographer-subject');
    const to = await end('person', 'mentioned-person');

    const loose = await findConnections(harness.pool, from, to, admin);
    expect(loose.length).toBe(1);
    const evidence = loose.routes[0]!.steps[0]!.evidence[0]!;
    expect(evidence.relation).toBe('mentioned');
    expect(evidence.date).toBeNull();
    expect(loose.routes[0]!.mentionOnly).toBe(1);

    const strict = await findConnections(harness.pool, from, to, admin, { recordedOnly: true });
    expect(strict.length).toBeNull();
  });

  it('ranks a route of recorded relationships above one that leans on a mention', async () => {
    const start = await makeEntity(harness.pool, 'person', 'Start Person', 'public');
    const goal = await makeEntity(harness.pool, 'person', 'Goal Person', 'public');
    const recorded = await makeEntity(harness.pool, 'organization', 'Zeta Ministry', 'public');
    await relate(start, recorded, 'member_of');
    await relate(goal, recorded, 'member_of');
    // An alphabetically earlier middle, joined to the goal only by prose.
    const middle = await makeEntity(harness.pool, 'person', 'Alpha Middle', 'public', {
      biography: 'Knew [[person:goal-person]].',
    });
    await relate(start, middle, 'associated_with');

    const result = await findConnections(
      harness.pool,
      await end('person', 'start-person'),
      await end('person', 'goal-person'),
      admin,
    );
    expect(result.length).toBe(2);
    expect(result.routes.map((route) => route.items[1]!.title)).toEqual([
      'Zeta Ministry',
      'Alpha Middle',
    ]);
  });

  it('lists only the shortest routes', async () => {
    const a = await makeEntity(harness.pool, 'person', 'End A', 'public');
    const b = await makeEntity(harness.pool, 'person', 'End B', 'public');
    const short = await makeEntity(harness.pool, 'person', 'Short Middle', 'public');
    const long1 = await makeEntity(harness.pool, 'person', 'Long One', 'public');
    const long2 = await makeEntity(harness.pool, 'person', 'Long Two', 'public');
    await relate(a, short, 'associated_with');
    await relate(short, b, 'associated_with');
    await relate(a, long1, 'associated_with');
    await relate(long1, long2, 'associated_with');
    await relate(long2, b, 'associated_with');

    const result = await findConnections(
      harness.pool,
      await end('person', 'end-a'),
      await end('person', 'end-b'),
      admin,
    );
    expect(result.length).toBe(2);
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0]!.items[1]!.title).toBe('Short Middle');
  });

  it('finds a route longer than two steps, from both ends', async () => {
    const ids: number[] = [];
    for (const name of ['Chain A', 'Chain B', 'Chain C', 'Chain D', 'Chain E']) {
      ids.push(await makeEntity(harness.pool, 'person', name, 'public'));
    }
    for (let index = 0; index + 1 < ids.length; index += 1) {
      await relate(ids[index]!, ids[index + 1]!, 'associated_with');
    }

    const result = await findConnections(
      harness.pool,
      await end('person', 'chain-a'),
      await end('person', 'chain-e'),
      admin,
    );
    expect(result.length).toBe(4);
    expect(result.routes[0]!.items.map((item) => item.title)).toEqual([
      'Chain A',
      'Chain B',
      'Chain C',
      'Chain D',
      'Chain E',
    ]);

    const capped = await findConnections(
      harness.pool,
      await end('person', 'chain-a'),
      await end('person', 'chain-e'),
      admin,
      { maxSteps: 3 },
    );
    expect(capped.length).toBeNull();
  });

  it('compares each step with the cutoff at the precision it was recorded', async () => {
    const officer = await makeEntity(harness.pool, 'person', 'An Officer', 'public');
    const leader = await makeEntity(harness.pool, 'person', 'A Leader', 'public');
    const council = await makeEntity(harness.pool, 'organization', 'A Council', 'public');
    // Recorded only as "1989": it could fall either side of 16 December.
    await relate(officer, council, 'member_of', { startDate: '1989-01-01', precision: 'year' });
    await relate(leader, council, 'member_of', { startDate: '1989-12-22', precision: 'day' });

    const result = await findConnections(
      harness.pool,
      await end('person', 'an-officer'),
      await end('person', 'a-leader'),
      admin,
      { cutoff: '1989-12-16' },
    );
    const route = result.routes[0]!;
    expect(route.steps.map((step) => step.timing)).toEqual(['uncertain', 'after']);
    expect(route.timing).toEqual({ before: 0, after: 1, uncertain: 1, undated: 0 });
    expect(route.steps[0]!.evidence[0]!.date).toBe('from 1989');
  });

  it('dates an undated step to an event by the event itself', async () => {
    const person = await makeEntity(harness.pool, 'person', 'A Protester', 'public');
    const other = await makeEntity(harness.pool, 'person', 'Another Protester', 'public');
    const rally = await makeEntity(harness.pool, 'event', 'A Rally', 'public', {
      startDate: '1989-12-17',
      startPrecision: 'day',
    });
    await relate(person, rally, 'participated_in');
    await relate(other, rally, 'participated_in', { startDate: '1989-12-10', precision: 'day' });

    const result = await findConnections(
      harness.pool,
      await end('person', 'a-protester'),
      await end('person', 'another-protester'),
      admin,
      { cutoff: '1989-12-16' },
    );
    const [first, second] = result.routes[0]!.steps;
    expect(first!.evidence[0]!.dateFromEvent).toBe(true);
    expect(first!.evidence[0]!.date).toBe('17 December 1989');
    expect(first!.timing).toBe('after');
    expect(second!.evidence[0]!.dateFromEvent).toBe(false);
    expect(second!.timing).toBe('before');
  });

  describe('the page', () => {
    it('is behind the admin guard', async () => {
      const response = await harness.app.inject({
        method: 'GET',
        url: '/admin/connections?from=person:a&to=person:b',
      });
      expect(response.statusCode).toBe(302);
    });

    it('prints a route, and offers a choice when a name matches several items', async () => {
      const first = await makeEntity(harness.pool, 'person', 'Ion Popescu', 'private');
      await makeEntity(harness.pool, 'person', 'Ion Popescu Junior', 'private');
      const front = await makeEntity(harness.pool, 'organization', 'The Front', 'private');
      const second = await makeEntity(harness.pool, 'person', 'Petre Roman', 'private');
      await relate(first, front, 'member_of', { startDate: '1989-12-22', precision: 'day' });
      await relate(second, front, 'member_of');

      const jar = await signIn(harness);
      const headers = { cookie: cookieHeader(jar) };

      const direct = await harness.app.inject({
        method: 'GET',
        url: '/admin/connections?from=person:ion-popescu&to=Petre%20Roman&before=1989-12-16',
        headers,
      });
      expect(direct.statusCode).toBe(200);
      expect(direct.body).toContain('The Front');
      expect(direct.body).toContain('Petre Roman');
      expect(direct.body).toContain('timing-after');
      expect(direct.body).toContain('noindex');

      const ambiguous = await harness.app.inject({
        method: 'GET',
        url: '/admin/connections?from=Popescu&to=Petre%20Roman',
        headers,
      });
      expect(ambiguous.statusCode).toBe(200);
      expect(ambiguous.body).toContain('Which first item did you mean?');
      expect(ambiguous.body).toContain('from=person%3Aion-popescu-junior');
    });

    it('ignores a date that is not a real one', async () => {
      await makeEntity(harness.pool, 'person', 'Somebody', 'private');
      const jar = await signIn(harness);
      const response = await harness.app.inject({
        method: 'GET',
        url: '/admin/connections?from=person:somebody&to=person:somebody&before=1989-13-45',
        headers: { cookie: cookieHeader(jar) },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('That date could not be read');
    });
  });
});
