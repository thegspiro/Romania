/**
 * The addresses a page gives for its scripts and styles.
 *
 * Requires MySQL. Without one the suite skips rather than fails.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, databaseAvailable, type Harness } from './helpers.js';

const available = await databaseAvailable();

describe.skipIf(!available)('scripts and styles of a page', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await createHarness();
  });

  afterAll(async () => {
    await harness?.close();
  });

  it('name the version of the file, and that address is served', async () => {
    const page = await harness.app.inject({ url: '/' });
    const style = /href="(\/assets\/css\/site\.css\?v=[0-9a-f]{12})"/.exec(page.body)?.[1];
    expect(style).toBeDefined();

    const file = await harness.app.inject({ url: style! });
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toContain('text/css');
  });
});
