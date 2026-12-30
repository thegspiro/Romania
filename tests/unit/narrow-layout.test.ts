import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');
const ADMIN_VIEWS = path.join(ROOT, 'src/views/admin');

/**
 * On a 390px phone an admin table fits three columns: the title, the
 * visibility badge and the actions. A fourth pushed Publish and View past the
 * edge of the screen, inside a table that scrolled sideways with nothing to
 * say so. `stack-narrow` turns each row into a block below 40rem instead, so a
 * table that grows a fourth column has to opt in to it.
 */
const tables = readdirSync(ADMIN_VIEWS, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.njk'))
  .flatMap((file) => {
    const source = readFileSync(path.join(ADMIN_VIEWS, file), 'utf8');
    return [...source.matchAll(/<table[^>]*class="([^"]*)"[\s\S]*?<\/table>/g)].map(
      (match, index) => ({
        name: `${file} #${index + 1}`,
        classes: (match[1] ?? '').split(/\s+/),
        columns: (match[0].match(/<th scope="col"/g) ?? []).length,
      }),
    );
  });

describe('admin tables on a phone', () => {
  it('finds the tables it is meant to check', () => {
    expect(tables.filter((table) => table.columns > 3).length).toBeGreaterThanOrEqual(4);
  });

  it.each(tables.filter((table) => table.columns > 3))(
    'stacks a table of more than three columns: $name',
    ({ classes }) => {
      expect(classes).toContain('stack-narrow');
    },
  );
});

describe('the graph and the CSP', () => {
  const css = readFileSync(path.join(ROOT, 'public/css/site.css'), 'utf8');
  const script = readFileSync(path.join(ROOT, 'public/js/graph.js'), 'utf8');

  // Cytoscape injects a <style> element unless one with this id exists, and
  // the CSP refuses it. graph.js leaves the marker only because the stylesheet
  // already carries the rule Cytoscape wanted; the two go together.
  it('gives the canvas the position Cytoscape would have injected', () => {
    expect(css).toMatch(/\.graph-canvas \{[^}]*position: relative;/);
  });

  it('tells Cytoscape the rule is already there', () => {
    expect(script).toContain("'__________cytoscape_stylesheet'");
  });
});
