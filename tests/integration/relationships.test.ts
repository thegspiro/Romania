/**
 * Roles, positions and periods on a relationship edge.
 *
 * Against a real MySQL, because the properties being asserted live in the
 * schema rather than in TypeScript: the widened unique key, the generated
 * `period_key` that folds NULL to the empty string, and the check constraints
 * on the date range and the role title.
 *
 * The visibility rule is asserted here too. An office is often the most
 * sensitive thing recorded about a person, and it rides on an edge that
 * already has its own visibility column; a leak would be a leak of the whole
 * claim, not just of a date.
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
import { makeEntity, makeArtifact } from './fixtures.js';
import {
  createRelationship,
  listPredicateChoices,
  listPredicates,
  listRelationshipsFor,
  setPredicateKinds,
  type Predicate,
} from '../../src/content/relationships.js';
import { ANONYMOUS, adminViewer } from '../../src/content/visibility.js';
import { queryRows } from '../../src/db/pool.js';
import type { RowDataPacket } from 'mysql2/promise';

const available = await databaseAvailable();

describe.skipIf(!available)('relationship roles and periods', () => {
  let harness: Harness;
  let admin: ReturnType<typeof adminViewer>;
  let predicates: Predicate[];
  let heldOffice: number;
  let memberOf: number;

  function predicateId(code: string): number {
    const found = predicates.find((predicate) => predicate.code === code);
    if (found === undefined) throw new Error(`no seeded predicate "${code}"`);
    return found.id;
  }

  beforeAll(async () => {
    harness = await createHarness();
    admin = adminViewer(harness.userId);
    predicates = await listPredicates(harness.pool);
    heldOffice = predicateId('held_office_in');
    memberOf = predicateId('member_of');
  });

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  /** A person and an organization, both public. */
  async function pair(): Promise<{ person: number; org: number }> {
    return {
      person: await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public'),
      org: await makeEntity(harness.pool, 'organization', 'Council of Ministers', 'public'),
    };
  }

  describe('the vocabulary', () => {
    it('seeds the office-holding predicates', () => {
      const codes = predicates.map((predicate) => predicate.code);
      expect(codes).toContain('held_office_in');
      expect(codes).toContain('commanded');
      expect(codes).toContain('reported_to');
    });

    it('reads an office predicate correctly from the other end', () => {
      const found = predicates.find((predicate) => predicate.code === 'held_office_in');
      expect(found?.label).toBe('Held office in');
      expect(found?.inverseLabel).toBe('Office held by');
    });
  });

  describe('recording an office', () => {
    it('stores the role and the period on the edge', async () => {
      const { person, org } = await pair();

      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'President of the Council of Ministers',
        startDate: '1940-09-06',
        endDate: '1944-08-23',
        datePrecision: 'day',
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.roleTitle).toBe('President of the Council of Ministers');
      expect(edge?.period.startDate).toBe('1940-09-06');
      expect(edge?.period.endDate).toBe('1944-08-23');
      expect(edge?.period.precision).toBe('day');
      expect(edge?.periodLabel).toBe('6 September 1940 – 23 August 1944');
    });

    it('reads the date back as the day it was stored, not shifted by a zone', async () => {
      // A DATE column arrives as a Date at UTC midnight. Reading it with
      // String(...).slice(0, 10) would produce "Fri Sep 06" instead.
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Minister',
        startDate: '1940-09-06',
        endDate: null,
        datePrecision: 'day',
        note: null,
        visibility: 'public',
      });

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.period.startDate).toBe('1940-09-06');
    });

    it('lets the role take the headline in the display label', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Prime Minister',
        startDate: '1941-01-01',
        endDate: '1944-01-01',
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.display).toBe('Prime Minister, 1941–1944');
    });

    it('keeps an unqualified edge exactly as it was', async () => {
      // The whole point of folding NULL to '' in period_key: an edge with no
      // office and no dates must behave the way it did before this existed.
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        note: null,
        visibility: 'public',
      });

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.roleTitle).toBeNull();
      expect(edge?.periodLabel).toBeNull();
      expect(edge?.display).toBe('Member of');
    });
  });

  describe('what counts as the same edge', () => {
    it('accepts two offices at the same organization', async () => {
      // The reason the unique key had to widen: a career is a sequence of
      // posts at one institution, not one post.
      const { person, org } = await pair();

      for (const [role, from, to] of [
        ['Minister of Defence', '1937-01-01', '1938-01-01'],
        ['President of the Council of Ministers', '1940-01-01', '1944-01-01'],
      ] as const) {
        const outcome = await createRelationship(harness.pool, {
          fromItemId: person,
          toItemId: org,
          predicateId: heldOffice,
          roleTitle: role,
          startDate: from,
          endDate: to,
          datePrecision: 'year',
          note: null,
          visibility: 'public',
        });
        expect(outcome.ok).toBe(true);
      }

      const edges = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edges).toHaveLength(2);
      // Earliest first, so a career reads in sequence.
      expect(edges.map((edge) => edge.roleTitle)).toEqual([
        'Minister of Defence',
        'President of the Council of Ministers',
      ]);
    });

    it('accepts the same office held twice in different periods', async () => {
      const { person, org } = await pair();
      const base = {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Chief of Staff',
        datePrecision: 'year' as const,
        note: null,
        visibility: 'public' as const,
      };

      expect(
        (
          await createRelationship(harness.pool, {
            ...base,
            startDate: '1934-01-01',
            endDate: null,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await createRelationship(harness.pool, {
            ...base,
            startDate: '1941-01-01',
            endDate: null,
          })
        ).ok,
      ).toBe(true);
    });

    it('still refuses an exact duplicate', async () => {
      const { person, org } = await pair();
      const input = {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Minister',
        startDate: '1940-01-01',
        endDate: '1941-01-01',
        datePrecision: 'year' as const,
        note: null,
        visibility: 'public' as const,
      };

      expect((await createRelationship(harness.pool, input)).ok).toBe(true);
      const second = await createRelationship(harness.pool, input);
      expect(second).toEqual({ ok: false, reason: 'duplicate' });
    });

    it('still refuses a duplicate that qualifies nothing', async () => {
      // MySQL treats NULLs as distinct in a unique index, so without the
      // generated key this is the case that would silently start passing.
      const { person, org } = await pair();
      const input = {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        note: null,
        visibility: 'public' as const,
      };

      expect((await createRelationship(harness.pool, input)).ok).toBe(true);
      expect(await createRelationship(harness.pool, input)).toEqual({
        ok: false,
        reason: 'duplicate',
      });
    });
  });

  describe('normalising what the form sends', () => {
    it('reads a blank or whitespace role as no role', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        roleTitle: '   ',
        note: null,
        visibility: 'public',
      });

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.roleTitle).toBeNull();
    });

    it('reads a malformed date as no date rather than failing the save', async () => {
      const { person, org } = await pair();
      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        startDate: 'sometime in 1940',
        endDate: '1941',
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.period.startDate).toBeNull();
      expect(edge?.period.endDate).toBeNull();
    });

    it('swaps a reversed range instead of tripping the check constraint', async () => {
      const { person, org } = await pair();
      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        startDate: '1944-01-01',
        endDate: '1940-01-01',
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.period.startDate).toBe('1940-01-01');
      expect(edge?.period.endDate).toBe('1944-01-01');
    });

    it('refuses an over-long role rather than truncating it', async () => {
      // Truncating an office would misstate the record silently, which is
      // worse than refusing the save.
      const { person, org } = await pair();
      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'x'.repeat(256),
        note: null,
        visibility: 'public',
      });
      expect(outcome).toEqual({ ok: false, reason: 'role_too_long' });

      expect(await listRelationshipsFor(harness.pool, person, admin)).toEqual([]);
    });

    it('reads an unknown precision as "unknown"', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        startDate: '1940-01-01',
        endDate: null,
        note: null,
        visibility: 'public',
      });

      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.period.precision).toBe('unknown');
      expect(edge?.periodLabel).toBe('from 1940');
    });
  });

  describe('the visibility rule still holds over the qualifier', () => {
    it('withholds the office when the edge itself is private', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Head of the Secret Police',
        startDate: '1940-01-01',
        endDate: null,
        datePrecision: 'year',
        note: null,
        visibility: 'private',
      });

      const anonymous = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(anonymous).toEqual([]);
      expect(JSON.stringify(anonymous)).not.toContain('Secret Police');

      const asAdmin = await listRelationshipsFor(harness.pool, person, admin);
      expect(asAdmin).toHaveLength(1);
      expect(asAdmin[0]?.roleTitle).toBe('Head of the Secret Police');
    });

    it('withholds a public office whose other end is private', async () => {
      // The edge is public, but naming the office would disclose that the
      // organization exists -- which is the disclosure, not the date.
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const org = await makeEntity(harness.pool, 'organization', 'Unnamed Bureau', 'private');
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Director',
        startDate: '1940-01-01',
        endDate: null,
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });

      const anonymous = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(anonymous).toEqual([]);
      expect(JSON.stringify(anonymous)).not.toContain('Unnamed Bureau');
      expect(JSON.stringify(anonymous)).not.toContain('Director');

      expect(await listRelationshipsFor(harness.pool, person, admin)).toHaveLength(1);
    });

    it('reads the office from the other end with the inverse label', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Prime Minister',
        startDate: '1941-01-01',
        endDate: null,
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });

      const [fromOrg] = await listRelationshipsFor(harness.pool, org, ANONYMOUS);
      expect(fromOrg?.inverted).toBe(true);
      expect(fromOrg?.label).toBe('Office held by');
      expect(fromOrg?.roleTitle).toBe('Prime Minister');
      expect(fromOrg?.other.title).toBe('Ion Antonescu');
    });
  });

  /**
   * Recording a connection from whichever page you are standing on.
   *
   * An edge is stored in one direction, but it is asserted from one of two
   * pages, and until now only the `from` end's page could do it: recording
   * "this institution had X as a member" meant navigating to X. These go
   * through the admin route rather than the repository, because the swap and
   * the vocabulary the form offers are what changed.
   */
  describe('asserting an edge from either end', () => {
    async function choiceValue(code: string, reverse: boolean): Promise<string> {
      const choices = await listPredicateChoices(harness.pool);
      const wanted = predicateId(code);
      const found = choices.find(
        (choice) => choice.predicateId === wanted && choice.reverse === reverse,
      );
      if (found === undefined) throw new Error(`no ${reverse ? 'reverse' : 'forward'} ${code}`);
      return found.value;
    }

    /** Posts the relationship form as it is rendered on `ownItemId`'s page. */
    async function submit(
      jar: Map<string, string>,
      ownItemId: number,
      fields: Record<string, string>,
    ): Promise<{ statusCode: number; location: string | undefined }> {
      const page = await getPage(harness, `/admin/people/${String(ownItemId)}/edit`, jar);
      return postForm(harness, '/admin/relationships', jar, {
        _csrf: page.csrf,
        fromItemId: String(ownItemId),
        returnTo: `/admin/people/${String(ownItemId)}/edit`,
        visibility: 'public',
        ...fields,
      });
    }

    it('reads a period as it is written, as exact as its less exact end', async () => {
      const { person } = await pair();
      const jar = await signIn(harness);
      const posted = await submit(jar, person, {
        predicate: await choiceValue('member_of', false),
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
        startDate: '6 September 1940',
        endDate: 'January 1941',
      });
      expect(posted.location).toContain('msg=relationship_added');
      const [edge] = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edge?.period).toEqual({
        startDate: '1940-09-06',
        endDate: '1941-01-01',
        precision: 'month',
      });
    });

    it('adds nothing when a date of the period cannot be read', async () => {
      const { person } = await pair();
      const jar = await signIn(harness);
      for (const startDate of ['wartime', 'c. 1940', '31 June 1940']) {
        const posted = await submit(jar, person, {
          predicate: await choiceValue('member_of', false),
          targetKind: 'organization',
          targetSlug: 'council-of-ministers',
          startDate,
        });
        expect(posted.location, startDate).toContain('msg=relationship_date_unread');
      }
      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toHaveLength(0);
    });

    it('offers both readings of an asymmetric predicate', async () => {
      const choices = await listPredicateChoices(harness.pool);
      const labels = choices.map((choice) => choice.label);
      expect(labels).toContain('Member of');
      expect(labels).toContain('Has member');
    });

    it('offers a symmetric predicate once, not twice', async () => {
      // Its inverse says the same thing, so two options would be a choice
      // between identical answers. This is the first read of `is_symmetric`.
      const choices = await listPredicateChoices(harness.pool);
      const associated = choices.filter((choice) => choice.label === 'Associated with');
      expect(associated).toHaveLength(1);
      expect(associated[0]?.reverse).toBe(false);
    });

    it('lists every reading alphabetically rather than grouped by predicate', async () => {
      const labels = (await listPredicateChoices(harness.pool)).map((choice) => choice.label);
      expect(labels).toEqual([...labels].sort());
    });

    it('swaps the ends when the reverse reading is chosen', async () => {
      const { person, org } = await pair();
      const jar = await signIn(harness);

      // Standing on the organization's page, saying it has X as a member.
      const page = await getPage(harness, `/admin/organizations/${String(org)}/edit`, jar);
      const posted = await postForm(harness, '/admin/relationships', jar, {
        _csrf: page.csrf,
        fromItemId: String(org),
        returnTo: `/admin/organizations/${String(org)}/edit`,
        predicate: await choiceValue('member_of', true),
        targetKind: 'person',
        targetSlug: 'ion-antonescu',
        visibility: 'public',
      });
      expect(posted.location).toContain('msg=relationship_added');

      // One row, stored person -> organization, exactly as it would have been
      // had it been entered from the person's page.
      const fromPerson = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(fromPerson).toHaveLength(1);
      expect(fromPerson[0]?.label).toBe('Member of');
      expect(fromPerson[0]?.inverted).toBe(false);
      expect(fromPerson[0]?.other.title).toBe('Council of Ministers');

      // And it reads correctly from the page it was entered on.
      const fromOrg = await listRelationshipsFor(harness.pool, org, ANONYMOUS);
      expect(fromOrg).toHaveLength(1);
      expect(fromOrg[0]?.label).toBe('Has member');
      expect(fromOrg[0]?.inverted).toBe(true);
    });

    it('sees a reverse entry of an edge that exists as the same edge', async () => {
      const { person, org } = await pair();
      const jar = await signIn(harness);

      await submit(jar, person, {
        predicate: await choiceValue('member_of', false),
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
      });

      // The same claim, entered from the other end. One edge, not two.
      const page = await getPage(harness, `/admin/organizations/${String(org)}/edit`, jar);
      const again = await postForm(harness, '/admin/relationships', jar, {
        _csrf: page.csrf,
        fromItemId: String(org),
        returnTo: `/admin/organizations/${String(org)}/edit`,
        predicate: await choiceValue('member_of', true),
        targetKind: 'person',
        targetSlug: 'ion-antonescu',
        visibility: 'public',
      });
      expect(again.location).toContain('msg=relationship_duplicate');
      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toHaveLength(1);
    });

    it('still reads a form that posts only predicateId as the forward direction', async () => {
      // That field always meant the forward reading, so an older form keeps
      // working rather than silently reversing.
      const { person } = await pair();
      const jar = await signIn(harness);

      const posted = await submit(jar, person, {
        predicateId: String(predicateId('member_of')),
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
      });
      expect(posted.location).toContain('msg=relationship_added');

      const edges = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(edges[0]?.label).toBe('Member of');
      expect(edges[0]?.inverted).toBe(false);
    });

    it('refuses a direction the vocabulary does not offer', async () => {
      const { person } = await pair();
      const jar = await signIn(harness);

      const posted = await submit(jar, person, {
        predicate: `${String(predicateId('member_of'))}:sideways`,
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
      });
      // Falls back to reading `predicateId`, which is absent, so the whole
      // thing is refused rather than guessed at.
      expect(posted.location).toContain('msg=relationship_invalid');
      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toEqual([]);
    });

    it('records who made the connection', async () => {
      const { person } = await pair();
      const jar = await signIn(harness);
      await submit(jar, person, {
        predicate: await choiceValue('member_of', false),
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
      });

      const rows = await queryRows<RowDataPacket & { action: string }>(
        harness.pool,
        "SELECT action FROM audit_log WHERE action LIKE 'relationship.%'",
      );
      expect(rows.map((row) => row.action)).toEqual(['relationship.create']);
    });
  });

  /**
   * An artifact is an end of an edge like any other item.
   *
   * `depicts` and `created_by` were seeded for artifacts in migration 0002 and
   * there was never a way to use them: the route admitted only the four entity
   * kinds, and no artifact page showed an edge. Widening one without the other
   * would leave the connection readable from one end only.
   */
  describe('artifacts as an end of an edge', () => {
    it('accepts an artifact as the far end and shows it from both pages', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      await makeArtifact(harness.pool, 'Portrait of the Marshal', 'public');
      const jar = await signIn(harness);

      const form = await getPage(harness, `/admin/people/${String(person)}/edit`, jar);
      const posted = await postForm(harness, '/admin/relationships', jar, {
        _csrf: form.csrf,
        fromItemId: String(person),
        returnTo: `/admin/people/${String(person)}/edit`,
        predicate: `${String(predicateId('depicts'))}:reverse`,
        targetKind: 'artifact',
        targetSlug: 'portrait-of-the-marshal',
        visibility: 'public',
      });
      expect(posted.location).toContain('msg=relationship_added');

      const onPerson = await harness.app.inject({ method: 'GET', url: '/people/ion-antonescu' });
      expect(onPerson.body).toContain('Portrait of the Marshal');

      // The end that had no listing at all before.
      const onArtifact = await harness.app.inject({
        method: 'GET',
        url: '/artifacts/portrait-of-the-marshal',
      });
      expect(onArtifact.statusCode).toBe(200);
      expect(onArtifact.body).toContain('Ion Antonescu');
      expect(onArtifact.body).toContain('/people/ion-antonescu');
      expect(onArtifact.body).toContain('Depicts');
    });

    it('withholds a private edge from an artifact page', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Hidden Sitter', 'public');
      const artifact = await makeArtifact(harness.pool, 'A Photograph', 'public');
      await createRelationship(harness.pool, {
        fromItemId: artifact,
        toItemId: person,
        predicateId: predicateId('depicts'),
        note: null,
        visibility: 'private',
      });

      const page = await harness.app.inject({ method: 'GET', url: '/artifacts/a-photograph' });
      expect(page.statusCode).toBe(200);
      expect(page.body).not.toContain('Hidden Sitter');
      expect(page.body).not.toContain('hidden-sitter');
    });

    it('refuses a kind that may not be an end of an edge', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const jar = await signIn(harness);

      const form = await getPage(harness, `/admin/people/${String(person)}/edit`, jar);
      const posted = await postForm(harness, '/admin/relationships', jar, {
        _csrf: form.csrf,
        fromItemId: String(person),
        returnTo: `/admin/people/${String(person)}/edit`,
        predicate: `${String(predicateId('member_of'))}:forward`,
        targetKind: 'essay',
        targetSlug: 'anything',
        visibility: 'public',
      });
      expect(posted.location).toContain('msg=relationship_invalid');
    });
  });

  /**
   * Publishing an edge after it was recorded.
   *
   * `setRelationshipVisibility` existed from the start with no route, so an
   * edge's visibility could only be chosen at creation and publishing one
   * later meant deleting it and entering it again.
   */
  describe('publishing an edge', () => {
    async function privateEdge(): Promise<{ person: number; id: number }> {
      const { person, org } = await pair();
      const created = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: memberOf,
        note: null,
        visibility: 'private',
      });
      if (!created.ok) throw new Error('fixture edge was refused');
      return { person, id: created.id };
    }

    it('makes a recorded edge public without re-entering it', async () => {
      const { person, id } = await privateEdge();
      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toEqual([]);

      const jar = await signIn(harness);
      const form = await getPage(harness, `/admin/people/${String(person)}/edit`, jar);
      const posted = await postForm(harness, `/admin/relationships/${String(id)}/visibility`, jar, {
        _csrf: form.csrf,
        visibility: 'public',
        returnTo: `/admin/people/${String(person)}/edit`,
      });
      expect(posted.location).toContain('msg=relationship_published');

      const visible = await listRelationshipsFor(harness.pool, person, ANONYMOUS);
      expect(visible).toHaveLength(1);
      expect(visible[0]?.visibility).toBe('public');
    });

    it('withdraws one again', async () => {
      const { person, id } = await privateEdge();
      const jar = await signIn(harness);
      const form = await getPage(harness, `/admin/people/${String(person)}/edit`, jar);

      for (const visibility of ['public', 'private']) {
        await postForm(harness, `/admin/relationships/${String(id)}/visibility`, jar, {
          _csrf: form.csrf,
          visibility,
          returnTo: `/admin/people/${String(person)}/edit`,
        });
      }

      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toEqual([]);
      const rows = await queryRows<RowDataPacket & { action: string }>(
        harness.pool,
        "SELECT action FROM audit_log WHERE action LIKE 'relationship.%' ORDER BY id",
      );
      expect(rows.map((row) => row.action)).toEqual([
        'relationship.publish',
        'relationship.unpublish',
      ]);
    });

    it('is not reachable without a session', async () => {
      const { person, id } = await privateEdge();
      const response = await harness.app.inject({
        method: 'POST',
        url: `/admin/relationships/${String(id)}/visibility`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ visibility: 'public' }).toString(),
      });
      expect(response.statusCode).not.toBe(200);
      expect(await listRelationshipsFor(harness.pool, person, ANONYMOUS)).toEqual([]);
    });
  });

  /**
   * What a predicate is allowed to connect.
   *
   * The vocabulary was untyped: "Born in" accepted an organization, silently.
   * A mistyped edge is not visibly wrong afterwards -- it is a false claim
   * sitting in the record -- so this is refused rather than warned about.
   *
   * The check lives in `createRelationship`, not in the route, so every caller
   * is governed by one rule. These tests go through the repository for that
   * reason, and through the route where the message matters.
   */
  describe('what a predicate may connect', () => {
    it('seeds a domain and a range for the verbs that have one', async () => {
      const predicates = await listPredicates(harness.pool);
      const bornIn = predicates.find((predicate) => predicate.code === 'born_in');
      expect(bornIn?.domainKinds).toEqual(['person']);
      expect(bornIn?.rangeKinds).toEqual(['place']);
    });

    it('leaves the catch-all verb unconstrained', async () => {
      // "Associated with" is the escape hatch for a connection the vocabulary
      // has no verb for. Typing it would remove the only way to record one.
      const predicates = await listPredicates(harness.pool);
      const associated = predicates.find((predicate) => predicate.code === 'associated_with');
      expect(associated?.domainKinds).toBeNull();
      expect(associated?.rangeKinds).toBeNull();
    });

    it('refuses an edge whose far end is the wrong kind', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const org = await makeEntity(harness.pool, 'organization', 'Council of Ministers', 'public');

      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error('expected a refusal');
      expect(outcome.reason).toBe('kind_mismatch');
      // The caller is told what would have been accepted, so the message can
      // say more than "no".
      expect(outcome.expected).toEqual({ subject: ['person'], target: ['place'] });
    });

    it('refuses an edge whose near end is the wrong kind', async () => {
      const place = await makeEntity(harness.pool, 'place', 'Bucharest', 'public');
      const other = await makeEntity(harness.pool, 'place', 'Iasi', 'public');

      const outcome = await createRelationship(harness.pool, {
        fromItemId: place,
        toItemId: other,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error('expected a refusal');
      expect(outcome.reason).toBe('kind_mismatch');
    });

    it('accepts the pairing the verb was typed for', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const place = await makeEntity(harness.pool, 'place', 'Bucharest', 'public');

      const outcome = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: place,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);
    });

    it('accepts anything for an unconstrained verb', async () => {
      const place = await makeEntity(harness.pool, 'place', 'Bucharest', 'public');
      const org = await makeEntity(harness.pool, 'organization', 'Council', 'public');

      const outcome = await createRelationship(harness.pool, {
        fromItemId: place,
        toItemId: org,
        predicateId: predicateId('associated_with'),
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);
    });

    it('reports an unknown item at either end rather than a driver error', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');

      const missingTarget = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: 999999,
        predicateId: predicateId('associated_with'),
        note: null,
        visibility: 'public',
      });
      expect(missingTarget).toEqual({ ok: false, reason: 'unknown_item' });

      // The `from` end used to be checked only by the foreign key.
      const missingSource = await createRelationship(harness.pool, {
        fromItemId: 999999,
        toItemId: person,
        predicateId: predicateId('associated_with'),
        note: null,
        visibility: 'public',
      });
      expect(missingSource).toEqual({ ok: false, reason: 'unknown_item' });
    });

    it('leaves connections already recorded exactly as they are', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const org = await makeEntity(harness.pool, 'organization', 'Council', 'public');

      // Recorded while the verb was unconstrained, the way every edge written
      // before migration 0014 was.
      await setPredicateKinds(harness.pool, predicateId('member_of'), null, null);
      const created = await createRelationship(harness.pool, {
        fromItemId: org,
        toItemId: person,
        predicateId: predicateId('member_of'),
        note: null,
        visibility: 'public',
      });
      expect(created.ok).toBe(true);

      // Typing the verb afterwards governs what may be asserted from now on;
      // it never re-checks the past and never removes an edge.
      await setPredicateKinds(harness.pool, predicateId('member_of'), ['person'], ['organization']);
      const edges = await listRelationshipsFor(harness.pool, org, ANONYMOUS);
      expect(edges).toHaveLength(1);
      expect(edges[0]?.other.title).toBe('Ion Antonescu');
    });

    it('tells the operator why, through the form', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      await makeEntity(harness.pool, 'organization', 'Council of Ministers', 'public');
      const jar = await signIn(harness);

      const form = await getPage(harness, `/admin/people/${String(person)}/edit`, jar);
      const posted = await postForm(harness, '/admin/relationships', jar, {
        _csrf: form.csrf,
        fromItemId: String(person),
        returnTo: `/admin/people/${String(person)}/edit`,
        predicate: `${String(predicateId('born_in'))}:forward`,
        targetKind: 'organization',
        targetSlug: 'council-of-ministers',
        visibility: 'public',
      });
      expect(posted.location).toContain('msg=relationship_kind_mismatch');
    });
  });

  /**
   * The picker only offers readings that make sense where it is rendered.
   *
   * Filtered on the server, so it works with JavaScript off: the form teaches
   * the vocabulary rather than relying on a refusal to correct a choice the
   * operator should never have been offered.
   */
  describe('the readings a page offers', () => {
    it('offers a person the verbs a person can be the subject of', async () => {
      const labels = (await listPredicateChoices(harness.pool, 'person')).map(
        (choice) => choice.label,
      );
      expect(labels).toContain('Born in');
      // A place is not born anywhere, so the forward reading is not a person's
      // to offer... but "Birthplace of" is the place's.
      expect(labels).not.toContain('Birthplace of');
    });

    it('offers a place the reverse reading instead', async () => {
      const labels = (await listPredicateChoices(harness.pool, 'place')).map(
        (choice) => choice.label,
      );
      expect(labels).toContain('Birthplace of');
      expect(labels).not.toContain('Born in');
    });

    it('carries what each reading may point at', async () => {
      const choices = await listPredicateChoices(harness.pool, 'person');
      const bornIn = choices.find((choice) => choice.label === 'Born in');
      expect(bornIn?.targetKinds).toEqual(['place']);
      expect(bornIn?.reverse).toBe(false);

      // The reverse reading swaps which constraint applies to which end.
      const places = await listPredicateChoices(harness.pool, 'place');
      const birthplace = places.find((choice) => choice.label === 'Birthplace of');
      expect(birthplace?.targetKinds).toEqual(['person']);
      expect(birthplace?.reverse).toBe(true);
    });

    it('keeps an unconstrained verb on every page', async () => {
      for (const kind of ['person', 'organization', 'place', 'event', 'artifact'] as const) {
        const labels = (await listPredicateChoices(harness.pool, kind)).map(
          (choice) => choice.label,
        );
        expect(labels).toContain('Associated with');
      }
    });

    it('filters nothing when no kind is given', async () => {
      const labels = (await listPredicateChoices(harness.pool)).map((choice) => choice.label);
      expect(labels).toContain('Born in');
      expect(labels).toContain('Birthplace of');
    });

    it('shows only the offered readings on the page itself', async () => {
      const place = await makeEntity(harness.pool, 'place', 'Bucharest', 'public');
      const jar = await signIn(harness);
      const page = await getPage(harness, `/admin/places/${String(place)}/edit`, jar);

      expect(page.body).toContain('Birthplace of');
      // The option text names what the reading accepts, so the form says what
      // it takes rather than leaving it to be discovered from a refusal.
      expect(page.body).toContain('→ person');
    });
  });

  /**
   * Correcting the vocabulary.
   *
   * The seeded values are a judgement about a history vocabulary, and a
   * refusal is hard, so a value judged wrong has to be fixable in the
   * interface rather than by a second migration.
   */
  describe('the vocabulary screen', () => {
    it('lists every verb with what it connects', async () => {
      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/vocabulary', jar);
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('Born in');
      expect(page.body).toContain('held_office_in');
    });

    it('retypes a verb, and the refusal follows', async () => {
      const person = await makeEntity(harness.pool, 'person', 'Ion Antonescu', 'public');
      const org = await makeEntity(harness.pool, 'organization', 'Council', 'public');

      const before = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });
      expect(before.ok).toBe(false);

      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/vocabulary', jar);
      const saved = await postForm(
        harness,
        `/admin/vocabulary/${String(predicateId('born_in'))}`,
        jar,
        { _csrf: page.csrf, domainKinds: 'person', rangeKinds: 'organization' },
      );
      expect(saved.location).toContain('msg=vocabulary_saved');

      const after = await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });
      expect(after.ok).toBe(true);
    });

    it('stores nothing ticked as "no opinion" rather than "connects nothing"', async () => {
      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/vocabulary', jar);
      await postForm(harness, `/admin/vocabulary/${String(predicateId('born_in'))}`, jar, {
        _csrf: page.csrf,
      });

      const predicates = await listPredicates(harness.pool);
      const bornIn = predicates.find((predicate) => predicate.code === 'born_in');
      expect(bornIn?.domainKinds).toBeNull();
      expect(bornIn?.rangeKinds).toBeNull();

      // And the verb is usable again, rather than being one that connects
      // nothing and so can never be chosen.
      const org = await makeEntity(harness.pool, 'organization', 'Council', 'public');
      const place = await makeEntity(harness.pool, 'place', 'Bucharest', 'public');
      const outcome = await createRelationship(harness.pool, {
        fromItemId: org,
        toItemId: place,
        predicateId: predicateId('born_in'),
        note: null,
        visibility: 'public',
      });
      expect(outcome.ok).toBe(true);
    });

    it('ignores a kind that may not be an end of an edge', async () => {
      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/vocabulary', jar);
      await postForm(harness, `/admin/vocabulary/${String(predicateId('born_in'))}`, jar, {
        _csrf: page.csrf,
        domainKinds: 'essay',
        rangeKinds: 'place',
      });

      const predicates = await listPredicates(harness.pool);
      const bornIn = predicates.find((predicate) => predicate.code === 'born_in');
      // 'essay' is dropped, which leaves nothing ticked on that side.
      expect(bornIn?.domainKinds).toBeNull();
      expect(bornIn?.rangeKinds).toEqual(['place']);
    });

    it('records the change', async () => {
      const jar = await signIn(harness);
      const page = await getPage(harness, '/admin/vocabulary', jar);
      await postForm(harness, `/admin/vocabulary/${String(predicateId('born_in'))}`, jar, {
        _csrf: page.csrf,
        domainKinds: 'person',
        rangeKinds: 'place',
      });

      const rows = await queryRows<RowDataPacket & { action: string }>(
        harness.pool,
        "SELECT action FROM audit_log WHERE action = 'predicate.retype'",
      );
      expect(rows).toHaveLength(1);
    });

    it('is not reachable without a session', async () => {
      const response = await harness.app.inject({
        method: 'POST',
        url: `/admin/vocabulary/${String(predicateId('born_in'))}`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ domainKinds: 'event' }).toString(),
      });
      expect(response.statusCode).not.toBe(200);

      const predicates = await listPredicates(harness.pool);
      expect(predicates.find((predicate) => predicate.code === 'born_in')?.domainKinds).toEqual([
        'person',
      ]);
    });
  });

  describe('the entity page', () => {
    it('shows the office and period as text, with no markup from the operator', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Minister <script>alert(1)</script>',
        startDate: '1940-01-01',
        endDate: '1944-01-01',
        datePrecision: 'year',
        note: null,
        visibility: 'public',
      });

      const page = await harness.app.inject({ method: 'GET', url: '/people/ion-antonescu' });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain('1940–1944');
      // Autoescape, never `| safe`: the operator types this field.
      expect(page.body).not.toContain('<script>alert(1)</script>');
      expect(page.body).toContain('&lt;script&gt;');
    });

    it('leaks nothing about a private office to an anonymous reader', async () => {
      const { person, org } = await pair();
      await createRelationship(harness.pool, {
        fromItemId: person,
        toItemId: org,
        predicateId: heldOffice,
        roleTitle: 'Head of the Secret Police',
        startDate: '1940-01-01',
        endDate: '1944-01-01',
        datePrecision: 'year',
        note: null,
        visibility: 'private',
      });

      const page = await harness.app.inject({ method: 'GET', url: '/people/ion-antonescu' });
      expect(page.statusCode).toBe(200);
      expect(page.body).not.toContain('Secret Police');
      expect(page.body).not.toContain('1940–1944');
      // No gap, no placeholder: the absence is indistinguishable from never
      // having existed.
      expect(page.body).not.toContain('withheld');
    });
  });
});
