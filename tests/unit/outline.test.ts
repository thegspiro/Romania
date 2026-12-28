/** Moving branches of an outline. Written as "a b1 c2": id and depth. */
import { describe, expect, it } from 'vitest';
import { placeBranch, stepTarget, type OutlineRow, type Step } from '../../src/content/outline.js';

const NAMES = 'abcdefgh';
const parse = (text: string): OutlineRow[] =>
  text.split(' ').map((word) => ({
    id: NAMES.indexOf(word.charAt(0)) + 1,
    depth: Number(word.slice(1)),
  }));
const show = (rows: OutlineRow[] | string): string =>
  typeof rows === 'string'
    ? rows
    : rows.map((row) => `${NAMES.charAt(row.id - 1)}${row.depth}`).join(' ');
const id = (name: string): number => NAMES.indexOf(name) + 1;

function step(outline: string, name: string, direction: Step): string {
  const rows = parse(outline);
  const to = stepTarget(rows, id(name), direction);
  return to === null ? 'stays' : show(placeBranch(rows, id(name), to.before, to.depth));
}

describe('moving a piece of an outline', () => {
  it.each<[string, string, Step, string]>([
    // A chapter goes past the whole of the next one, with its own sections.
    ['a0 b1 c0 d1 e0', 'a', 'down', 'c0 d1 a0 b1 e0'],
    ['a0 b1 c0 d1 e0', 'c', 'up', 'c0 d1 a0 b1 e0'],
    ['a0 b1 c0 d1 e0', 'e', 'up', 'a0 b1 e0 c0 d1'],
    // A section at the edge of its chapter goes into the next or the last one.
    ['a0 b1 c0 d1', 'b', 'down', 'a0 c0 b1 d1'],
    ['a0 b1 c0 d1', 'd', 'up', 'a0 b1 d1 c0'],
    // The ends.
    ['a0 b1', 'b', 'up', 'stays'],
    ['a0 b1', 'b', 'down', 'stays'],
    ['a0 b1', 'a', 'up', 'stays'],
    // In: under the piece above. Out: after everything it was part of.
    ['a0 b0 c1', 'b', 'in', 'a0 b1 c2'],
    ['a0 b1', 'b', 'in', 'stays'],
    ['a0 b1', 'a', 'in', 'stays'],
    ['a0 b1 c2 d1 e0', 'b', 'out', 'a0 d1 b0 c1 e0'],
    ['a0 b1', 'a', 'out', 'stays'],
    ['a0 b1 c2 d3 e4 f5', 'b', 'in', 'stays'],
  ])('%s: %s %s gives %s', (outline, name, direction, expected) => {
    expect(step(outline, name, direction)).toBe(expected);
  });

  it.each<[string, string, string | null, number, string]>([
    ['a0 b1 c0', 'c', 'b', 1, 'a0 c1 b1'],
    // Not shallower than what follows, which would become part of it.
    ['a0 b1 c0', 'c', 'b', 0, 'a0 c1 b1'],
    // Not deeper than one below the piece above.
    ['a0 b1 c0', 'c', null, 5, 'a0 b1 c2'],
    ['a0 b1 c0', 'c', 'a', 3, 'c0 a0 b1'],
    // Dropped on itself or its own section.
    ['a0 b1 c0', 'a', 'b', 0, 'unchanged'],
    ['a0 b1 c0', 'a', 'c', 0, 'unchanged'],
    ['a0 b1 c2 d3 e4 f0 g1', 'f', null, 5, 'too_deep'],
    ['a0 b1 c2 d3 e4 f0 g1', 'f', 'e', 4, 'a0 b1 c2 d3 f4 g5 e4'],
    ['a0 b1 c2 d3 e4 f0 g1 h2', 'f', 'e', 4, 'too_deep'],
    ['a0', 'b', null, 0, 'unknown_section'],
    ['a0 b0', 'b', 'c', 0, 'unknown_section'],
  ])('%s: %s before %s at %i gives %s', (outline, name, before, depth, expected) => {
    const rows = parse(outline);
    expect(show(placeBranch(rows, id(name), before === null ? null : id(before), depth))).toBe(
      expected,
    );
  });
});
