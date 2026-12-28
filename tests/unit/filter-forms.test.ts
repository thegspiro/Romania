import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const VIEWS = path.resolve(import.meta.dirname, '../../src/views');

/**
 * `.filter-form` is a grid, so each of its children is a cell. A label left
 * beside its control rather than around it becomes a cell of its own, and is
 * then drawn next to a different control.
 */
const forms = readdirSync(VIEWS, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.njk'))
  .flatMap((file) => {
    const source = readFileSync(path.join(VIEWS, file), 'utf8');
    return [...source.matchAll(/<form[^>]*class="filter-form"[\s\S]*?<\/form>/g)].map(
      (match, index) => ({ name: `${file} #${index + 1}`, html: match[0] }),
    );
  });

describe('filter forms', () => {
  it('finds the forms it is meant to check', () => {
    expect(forms.length).toBeGreaterThanOrEqual(9);
  });

  it.each(forms)('keeps labels and buttons in a field: $name', ({ html }) => {
    const outside = html.replace(/<p class="field[^"]*">[\s\S]*?<\/p>/g, '');

    expect(outside).not.toMatch(/<label for=/);
    expect(outside).not.toMatch(/<button/);
  });
});
