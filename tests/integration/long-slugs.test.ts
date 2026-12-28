/**
 * Pages addressed by a long slug.
 *
 * `slugify` allows 190 characters and academic titles use them. Fastify's
 * router refuses a parameter past 100 by default, before any handler runs, so
 * a source with a long title was saved, listed and linked -- and the link
 * answered 414. These tests pin that the router accepts whatever the slug
 * generator can produce.
 *
 * Requires MySQL. Without one the suite skips rather than fails.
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
import { makeEntity, makeSource } from './fixtures.js';
import { MAX_SLUG_LENGTH, slugify } from '../../src/content/slug.js';

const available = await databaseAvailable();

// Longer than a slug can be, so the slug is cut to exactly the maximum.
const TITLE = 'a'.repeat(MAX_SLUG_LENGTH + 10);
const SLUG = slugify(TITLE);

describe.skipIf(!available)('long slugs', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await truncateContent(harness.pool);
  });

  it('exercises the longest slug the generator produces', () => {
    expect(SLUG).toHaveLength(MAX_SLUG_LENGTH);
  });

  it('serves a public source at the maximum slug length', async () => {
    await makeSource(harness.pool, TITLE, 'public');

    const response = await harness.app.inject({ method: 'GET', url: `/sources/${SLUG}` });
    expect(response.statusCode).toBe(200);
  });

  it('serves the graph, whose parameter shares a segment with .json', async () => {
    await makeEntity(harness.pool, 'person', TITLE, 'public');

    const response = await harness.app.inject({ method: 'GET', url: `/graph/people/${SLUG}.json` });
    expect(response.statusCode).toBe(200);
  });

  it('answers 404 for a private source, exactly as for one that does not exist', async () => {
    await makeSource(harness.pool, TITLE, 'private');

    const hidden = await harness.app.inject({ method: 'GET', url: `/sources/${SLUG}` });
    const missing = await harness.app.inject({
      method: 'GET',
      url: `/sources/${'b'.repeat(MAX_SLUG_LENGTH)}`,
    });
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(hidden.body).not.toContain(TITLE);

    const admin = await signIn(harness);
    const visible = await harness.app.inject({
      method: 'GET',
      url: `/sources/${SLUG}`,
      headers: { cookie: cookieHeader(admin) },
    });
    expect(visible.statusCode).toBe(200);
  });
});
