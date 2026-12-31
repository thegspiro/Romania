/**
 * Grouping government records into channels, without a database.
 *
 * Pinned: spellings fold before they group; several recipients split on `;`
 * and line breaks, never on commas; a spelling the operator mapped groups
 * under the organization; a date is held to the precision recorded, both for
 * a range and against a cutoff.
 */
import { describe, expect, it } from 'vitest';
import {
  buildReportingFlows,
  cslDocumentDate,
  documentDateLabel,
  normaliseParty,
  splitParties,
  type PartyAlias,
  type ReportingDocument,
} from '../../src/content/reporting.js';

function doc(
  id: number,
  date: string | null,
  precision: 'day' | 'month' | 'year' | null,
  fromParty: string | null,
  toParty: string | null,
): ReportingDocument {
  return {
    id,
    title: `Cable ${id}`,
    href: `/sources/cable-${id}`,
    editHref: `/admin/sources/${id}/edit`,
    date,
    precision,
    dateLabel: documentDateLabel(date, precision),
    fromParty,
    toParty,
    cableNumber: null,
    classification: null,
    senders: splitParties(fromParty),
    recipients: splitParties(toParty),
  };
}

const EMBASSY: PartyAlias = {
  spelling: 'AMEMBASSY BUCHAREST',
  organization: { id: 7, title: 'US Embassy Bucharest', href: '/organizations/us-embassy' },
};
const EMBASSY_TOO: PartyAlias = { ...EMBASSY, spelling: 'EMBASSY BUCHAREST' };

describe('parties', () => {
  it('folds case and spacing', () => {
    expect(normaliseParty('  AmEmbassy\tBucharest ')).toBe('AMEMBASSY BUCHAREST');
  });

  it('splits on semicolons and line breaks, never on commas', () => {
    expect(splitParties('SECSTATE WASHDC; AMEMBASSY MOSCOW\nUSMISSION NATO')).toEqual([
      'SECSTATE WASHDC',
      'AMEMBASSY MOSCOW',
      'USMISSION NATO',
    ]);
    expect(splitParties('Department of State, Bureau of Intelligence and Research')).toEqual([
      'DEPARTMENT OF STATE, BUREAU OF INTELLIGENCE AND RESEARCH',
    ]);
    expect(splitParties('X; x ;')).toEqual(['X']);
    expect(splitParties(null)).toEqual([]);
  });
});

describe('cslDocumentDate', () => {
  it('reads the precision the record was given', () => {
    expect(
      cslDocumentDate({
        id: 'x',
        title: 'X',
        type: 'report',
        issued: { 'date-parts': [[1989, 12, 17]] },
      }),
    ).toEqual({
      date: '1989-12-17',
      precision: 'day',
    });
    expect(
      cslDocumentDate({
        id: 'x',
        title: 'X',
        type: 'report',
        issued: { 'date-parts': [[1989, 12]] },
      }),
    ).toEqual({
      date: '1989-12-01',
      precision: 'month',
    });
    expect(
      cslDocumentDate({ id: 'x', title: 'X', type: 'report', issued: { 'date-parts': [[1989]] } }),
    ).toEqual({
      date: '1989-01-01',
      precision: 'year',
    });
    expect(cslDocumentDate({ id: 'x', title: 'X', type: 'report' })).toEqual({
      date: null,
      precision: null,
    });
  });

  it('reads a record it cannot parse as undated', () => {
    expect(cslDocumentDate({ nonsense: true })).toEqual({ date: null, precision: null });
  });

  it('labels a date no more exactly than it was recorded', () => {
    expect(documentDateLabel('1989-12-17', 'day')).toBe('17 December 1989');
    expect(documentDateLabel('1989-12-01', 'month')).toBe('December 1989');
    expect(documentDateLabel('1989-01-01', 'year')).toBe('1989');
  });
});

describe('buildReportingFlows', () => {
  it('groups spellings of one embassy under its organization', () => {
    const flows = buildReportingFlows(
      [
        doc(1, '1989-12-17', 'day', 'AMEMBASSY BUCHAREST', 'SECSTATE WASHDC'),
        doc(2, '1989-12-18', 'day', 'Embassy  Bucharest', 'SecState WashDC'),
        doc(3, '1989-12-18', 'day', 'SECSTATE WASHDC', 'AMEMBASSY BUCHAREST'),
      ],
      [EMBASSY, EMBASSY_TOO],
    );
    expect(
      flows.channels.map((channel) => [channel.from.label, channel.to.label, channel.documents]),
    ).toEqual([
      ['US Embassy Bucharest', 'SECSTATE WASHDC', 2],
      ['SECSTATE WASHDC', 'US Embassy Bucharest', 1],
    ]);
    expect(flows.channels[0]).toMatchObject({ first: '1989-12-17', last: '1989-12-18' });
    expect(flows.unmapped).toEqual([{ spelling: 'SECSTATE WASHDC', documents: 3 }]);
  });

  it('counts a cable once per channel, and once on each channel it was copied to', () => {
    const flows = buildReportingFlows(
      [
        doc(
          1,
          '1989-12-20',
          'day',
          'AMEMBASSY BUCHAREST; EMBASSY BUCHAREST',
          'SECSTATE WASHDC; AMEMBASSY MOSCOW',
        ),
      ],
      [EMBASSY, EMBASSY_TOO],
    );
    expect(flows.channels.map((channel) => [channel.to.label, channel.documents])).toEqual([
      ['AMEMBASSY MOSCOW', 1],
      ['SECSTATE WASHDC', 1],
    ]);
    expect(flows.total).toBe(1);
  });

  it('keeps a document with no recipient, under "not recorded"', () => {
    const flows = buildReportingFlows([doc(1, null, null, 'CIA', null)], []);
    expect(flows.channels[0]?.to.label).toBe('Recipient not recorded');
  });

  it('leaves out of a range a date that may fall outside it', () => {
    const flows = buildReportingFlows(
      [
        doc(1, '1989-12-17', 'day', 'A', 'B'),
        doc(2, '1989-12-01', 'month', 'A', 'B'),
        doc(3, null, null, 'A', 'B'),
        doc(4, '1990-01-02', 'day', 'A', 'B'),
      ],
      [],
      { from: '1989-12-10', to: '1989-12-31' },
    );
    expect(flows.documents.map((document) => document.id)).toEqual([1]);
    expect(flows.undatedLeftOut).toBe(1);
  });

  it('places each document against the cutoff at its own precision', () => {
    const flows = buildReportingFlows(
      [
        doc(1, '1989-12-10', 'day', 'A', 'B'),
        doc(2, '1989-12-20', 'day', 'A', 'B'),
        doc(3, '1989-12-01', 'month', 'A', 'B'),
        doc(4, null, null, 'A', 'B'),
      ],
      [],
      { cutoff: '1989-12-16' },
    );
    expect(flows.channels[0]?.timing).toEqual({ before: 1, after: 1, uncertain: 1, undated: 1 });
  });

  it('counts by day across a short range, and says what it could not place', () => {
    const flows = buildReportingFlows(
      [
        doc(1, '1989-12-17', 'day', 'A', 'B'),
        doc(2, '1989-12-17', 'day', 'A', 'B'),
        doc(3, '1989-12-19', 'day', 'A', 'B'),
      ],
      [],
      { from: '1989-12-16', to: '1989-12-20' },
    );
    expect(flows.bucketUnit).toBe('day');
    expect(flows.buckets.map((bucket) => [bucket.key, bucket.count])).toEqual([
      ['1989-12-16', 0],
      ['1989-12-17', 2],
      ['1989-12-18', 0],
      ['1989-12-19', 1],
      ['1989-12-20', 0],
    ]);
  });

  it('counts by month across a long span, leaving out documents dated by year', () => {
    const flows = buildReportingFlows(
      [
        doc(1, '1989-10-03', 'day', 'A', 'B'),
        doc(2, '1990-02-01', 'month', 'A', 'B'),
        doc(3, '1989-01-01', 'year', 'A', 'B'),
      ],
      [],
    );
    expect(flows.bucketUnit).toBe('month');
    expect(flows.buckets[0]?.key).toBe('1989-01');
    expect(flows.buckets.find((bucket) => bucket.key === '1989-10')?.count).toBe(1);
    expect(flows.buckets.at(-1)?.key).toBe('1990-02');
    expect(flows.unbucketed).toBe(1);
  });

  it('lists one channel when asked, by its key', () => {
    const flows = buildReportingFlows(
      [doc(1, '1989-12-17', 'day', 'A', 'B'), doc(2, '1989-12-18', 'day', 'C', 'B')],
      [],
      { channel: 'text:C|text:B' },
    );
    expect(flows.selected?.from.label).toBe('C');
    expect(flows.documents.map((document) => document.id)).toEqual([2]);
  });
});
