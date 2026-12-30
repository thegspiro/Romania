import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const VIEWS = path.resolve(import.meta.dirname, '../../src/views');

/**
 * A page's blocks run inside its layout, so a name the layout sets replaces the
 * page's own. The header once set `sections`, which a manuscript lists, and the
 * side menu `here`, which left every form on a source's text posting to "false".
 */
const files = readdirSync(VIEWS, { recursive: true, encoding: 'utf8' }).filter((file) =>
  file.endsWith('.njk'),
);
const read = (file: string): string =>
  readFileSync(path.join(VIEWS, file), 'utf8').replace(/\{#[\s\S]*?#\}/g, '');
const isLayout = (file: string): boolean => file.startsWith('layouts');

const names = files
  .filter(isLayout)
  .flatMap((file) => [...read(file).matchAll(/\{%-?\s*set\s+(\w+)/g)].map((match) => match[1]));

describe('names the layouts set', () => {
  it('finds them', () => {
    expect(names.length).toBeGreaterThan(0);
  });

  it.each(names)('no page uses "%s" for something else', (name) => {
    const used = new RegExp(`\\{[{%][^}]*(?<!['\\w./-])${String(name)}(?!['\\w-])`);
    expect(files.filter((file) => !isLayout(file) && used.test(read(file)))).toEqual([]);
  });
});
