/** The entries of the one timeline in a text, with the accounts given. */
import { combinedFootnote, parseTimelineDirectives } from '../../src/content/markdown.js';
import { timelineDirectiveKey, type TimelineEntry } from '../../src/content/timeline.js';

export function timelineOf(
  markdown: string,
  accounts: readonly string[] = [],
): Map<string, TimelineEntry[]> {
  const entries = accounts.map((account, index): TimelineEntry => ({
    id: index + 1,
    slug: `event-${index + 1}`,
    title: `Event ${index + 1}`,
    href: `/events/event-${index + 1}`,
    visibility: 'public',
    summary: null,
    dates: {
      startDate: '1941-01-01',
      endDate: null,
      startTime: null,
      endTime: null,
      startPrecision: 'year',
      endPrecision: 'unknown',
      isCirca: false,
    },
    dateLabel: '1941',
    place: null,
    bounds: null,
    footnote: combinedFootnote(account),
  }));
  return new Map(
    parseTimelineDirectives(markdown).map((directive) => [
      timelineDirectiveKey(directive),
      entries,
    ]),
  );
}
