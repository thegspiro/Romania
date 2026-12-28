import { describe, expect, it } from 'vitest';
import { NIGHTLY_HOUR, nightlyIsDue } from '../../src/content/nightly.js';

/** A moment on the server's own clock, which is what "nightly" is measured by. */
function at(day: number, hour: number): Date {
  return new Date(2026, 11, day, hour, 30);
}

describe('nightlyIsDue', () => {
  it('waits for the night', () => {
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR - 1), at(9, NIGHTLY_HOUR))).toBe(false);
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR), at(9, NIGHTLY_HOUR))).toBe(true);
  });

  it('runs once a day', () => {
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR + 1), at(10, NIGHTLY_HOUR))).toBe(false);
    expect(nightlyIsDue(at(10, 23), at(10, NIGHTLY_HOUR))).toBe(false);
  });

  it('catches up when the server was off, or has only just started', () => {
    expect(nightlyIsDue(at(10, 14), at(8, NIGHTLY_HOUR))).toBe(true);
    expect(nightlyIsDue(at(10, 14), null)).toBe(true);
    // Started after midnight, having missed the run of the day before.
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR - 2), at(8, NIGHTLY_HOUR))).toBe(true);
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR - 2), null)).toBe(true);
  });

  it('counts a late run the evening before as that day, not this one', () => {
    expect(nightlyIsDue(at(10, NIGHTLY_HOUR), at(9, 23))).toBe(true);
  });
});
