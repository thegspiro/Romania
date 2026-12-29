/**
 * When the nightly run is due.
 *
 * The web service does this work itself, from the hourly sweep in
 * `src/index.ts`, because it re-reads references and the worker must not learn
 * how. See `reprojectAll` for what runs.
 */

/** By the server's own clock, which is UTC in the container unless TZ is set. */
export const NIGHTLY_HOUR = 3;

/** True when nothing has run since the hour last came round. */
export function nightlyIsDue(now: Date, lastRun: Date | null): boolean {
  const dueAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), NIGHTLY_HOUR);
  if (now < dueAt) dueAt.setDate(dueAt.getDate() - 1);
  return lastRun === null || lastRun < dueAt;
}
