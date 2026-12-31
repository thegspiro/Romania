/**
 * The date arithmetic behind "before" and "after" on a route.
 *
 * The rule being pinned: a step is `before` a cutoff only when even the
 * latest reading of an imprecise date falls on or before it. "1989" against
 * 16 December 1989 is `uncertain`, because a year does not vouch for its month.
 */
import { describe, expect, it } from 'vitest';
import { latestReading, parseItemReference, timingOf } from '../../src/content/connections.js';

describe('latestReading', () => {
  it('reads a day as itself', () => {
    expect(latestReading('1989-12-16', 'day')).toBe('1989-12-16');
    expect(latestReading('1989-12-16', 'minute')).toBe('1989-12-16');
  });

  it('reads a month as its last day, leap years included', () => {
    expect(latestReading('1989-12-01', 'month')).toBe('1989-12-31');
    expect(latestReading('1988-02-01', 'month')).toBe('1988-02-29');
    expect(latestReading('1989-02-01', 'month')).toBe('1989-02-28');
  });

  it('reads a year, and a date of unstated precision, as 31 December', () => {
    expect(latestReading('1989-01-01', 'year')).toBe('1989-12-31');
    expect(latestReading('1989-06-02', 'unknown')).toBe('1989-12-31');
  });

  it('reads a decade as its last day', () => {
    expect(latestReading('1980-01-01', 'decade')).toBe('1989-12-31');
  });
});

describe('timingOf', () => {
  const cutoff = '1989-12-16';

  it('is before when even the latest reading is on or before the cutoff', () => {
    expect(timingOf('1985-01-01', null, 'year', cutoff)).toBe('before');
    expect(timingOf('1989-12-16', null, 'day', cutoff)).toBe('before');
    expect(timingOf('1989-11-01', null, 'month', cutoff)).toBe('before');
  });

  it('is after when even the earliest reading falls after it', () => {
    expect(timingOf('1989-12-22', null, 'day', cutoff)).toBe('after');
    expect(timingOf('1990-01-01', null, 'year', cutoff)).toBe('after');
  });

  it("can't tell when an imprecise date straddles the cutoff", () => {
    expect(timingOf('1989-01-01', null, 'year', cutoff)).toBe('uncertain');
    expect(timingOf('1989-12-01', null, 'month', cutoff)).toBe('uncertain');
    expect(timingOf('1980-01-01', null, 'decade', cutoff)).toBe('uncertain');
  });

  it('takes an end alone as proof of having begun by then, and no more', () => {
    expect(timingOf(null, '1988-05-01', 'month', cutoff)).toBe('before');
    expect(timingOf(null, '1990-05-01', 'month', cutoff)).toBe('uncertain');
  });

  it('is undated when nothing is recorded', () => {
    expect(timingOf(null, null, 'unknown', cutoff)).toBe('undated');
  });
});

describe('parseItemReference', () => {
  it('accepts the reference picker vocabulary', () => {
    expect(parseItemReference('person:ion-iliescu')).toEqual({
      kind: 'person',
      slug: 'ion-iliescu',
    });
    expect(parseItemReference(' event:timisoara-protests ')).toEqual({
      kind: 'event',
      slug: 'timisoara-protests',
    });
  });

  it('refuses a kind a route cannot start at, and anything not a slug', () => {
    expect(parseItemReference('source:a-book')).toBeNull();
    expect(parseItemReference('cite:a-book')).toBeNull();
    expect(parseItemReference('person:Ion Iliescu')).toBeNull();
    expect(parseItemReference('Ion Iliescu')).toBeNull();
    expect(parseItemReference(42)).toBeNull();
  });
});
