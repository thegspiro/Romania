import { describe, expect, it } from 'vitest';
import { agoLabel, summarizeOutline } from '../../src/content/dashboard.js';
import type { OutlineEntry } from '../../src/content/outline.js';

describe('agoLabel', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  it.each([
    ['2026-12-30T12:00:05Z', 'just now'],
    ['2026-12-30T11:59:30Z', 'just now'],
    ['2026-12-30T11:59:00Z', '1 minute ago'],
    ['2026-12-30T11:01:00Z', '59 minutes ago'],
    ['2026-12-30T11:00:00Z', '1 hour ago'],
    ['2026-12-29T12:00:00Z', '1 day ago'],
    ['2026-11-30T12:00:00Z', '30 days ago'],
    ['2026-11-01T12:00:00Z', 'on 1 November 2026'],
  ])('%s is "%s"', (then, label) => {
    expect(agoLabel(new Date(then), now)).toBe(label);
  });
});

/** "depth words/target", and "!" for final. */
function outline(text: string): OutlineEntry[] {
  const rows = text.split(', ').map((row) => {
    const [, depth, words, target, final] = /^(\d) (\d+)(?:\/(\d+))?(!)?$/.exec(row) ?? [];
    return { depth: Number(depth), words: Number(words), target, final };
  });
  return rows.map((row, index) => {
    const next = rows.findIndex((other, at) => at > index && other.depth <= row.depth);
    const branch = rows.slice(index, next === -1 ? rows.length : next);
    return {
      id: index,
      itemId: index,
      kind: 'essay',
      slug: '',
      title: '',
      ownTitle: '',
      position: index,
      depth: row.depth,
      role: 'body',
      visibility: 'private',
      wordCount: row.words,
      wordTarget:
        row.target === undefined ? null : { low: Number(row.target), high: Number(row.target) },
      isOn: true,
      href: '',
      status: row.final === undefined ? 'draft' : 'final',
      marks: 0,
      hasSections: branch.length > 1,
      totalWords: branch.reduce((total, member) => total + member.words, 0),
    } satisfies OutlineEntry;
  });
}

describe('summarizeOutline', () => {
  it('adds up words and finished pieces', () => {
    expect(summarizeOutline(outline('0 100!, 1 50, 0 25'))).toEqual({
      words: 175,
      pieces: 3,
      finished: 1,
      target: null,
    });
  });

  it('counts a target inside another only once', () => {
    const result = summarizeOutline(outline('0 100/1000, 1 50/300, 2 5/50, 0 25, 0 10/200'));
    expect(result.target).toEqual({ written: 165, wanted: 1200 });
  });

  it('counts the targets of sections when their chapter has none', () => {
    const result = summarizeOutline(outline('0 100, 1 50/300, 1 20/100'));
    expect(result.target).toEqual({ written: 70, wanted: 400 });
  });
});
