/** Scripts and styles get a new address when they change, and only then. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assetAddresses } from '../../src/http/assets.js';

describe('addresses of scripts and styles', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'assets-'));
    mkdirSync(join(root, 'js'));
    writeFileSync(join(root, 'js', 'one.js'), 'one');
    writeFileSync(join(root, 'js', 'two.js'), 'two');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('changes the address of a changed file and of no other', () => {
    const before = assetAddresses(root);
    writeFileSync(join(root, 'js', 'one.js'), 'one, changed');
    const after = assetAddresses(root);

    expect(before('js/one.js')).toMatch(/^\/assets\/js\/one\.js\?v=[0-9a-f]{12}$/);
    expect(after('js/one.js')).not.toBe(before('js/one.js'));
    expect(after('js/two.js')).toBe(before('js/two.js'));
  });

  it('gives a file that is not there its plain address', () => {
    expect(assetAddresses(root)('js/gone.js')).toBe('/assets/js/gone.js');
  });

  it('is what every template uses', () => {
    const views = fileURLToPath(new URL('../../src/views/', import.meta.url));
    const written = readdirSync(views, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.njk'))
      .filter((name) => readFileSync(join(views, name), 'utf8').includes('"/assets/'));
    expect(written).toEqual([]);
  });
});
