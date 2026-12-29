/**
 * What is unfinished in a manuscript, before it goes to anybody.
 *
 * It reads what a document made now would hold: the pieces and parts that are
 * switched on, as last saved. It changes nothing and blocks nothing by itself.
 *
 * Administrator only: it lists marks and reads the texts of sources.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { isCitedByPage, missingDetails, parseStoredCslItem } from '../citations/csl.js';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { PART_LABELS, listParts, partState } from './document-parts.js';
import {
  citableCsl,
  governmentRecordFromRow,
  governmentSelectColumns,
} from './government-records.js';
import { listSections, printedSections, type ManuscriptRecord } from './manuscripts.js';
import { markContext, parseMarks, type MarkKind } from './marks.js';
import { parseTimelineDirectives } from './markdown.js';
import { resolveTargets } from './mentions.js';
import {
  checkQuotation,
  findQuotations,
  preparePages,
  type QuotationVerdict,
  type SourcePages,
} from './quotation-check.js';
import { parseReferences, targetKind, type ParsedReference } from './references.js';
import { resolveTimelineBlocks } from './render-context.js';
import { countPages, readPages } from './source-text.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';

/** Where something was found: a piece of the outline, an event in a timeline, or a part. */
export interface Place {
  title: string;
  /** Null for a part, whose text is in the manuscript's settings. */
  item: { kind: string; id: number } | null;
}

export interface CheckedMark {
  place: Place;
  kind: MarkKind;
  code: string;
  context: string;
}

export interface CheckedSource {
  id: number;
  title: string;
  missing: string[];
}

export interface CheckedCitation {
  place: Place;
  context: string;
  /** The source's title, or the slug of a reference that leads nowhere. */
  target: string;
}

export interface CheckedQuotation {
  place: Place;
  passage: string;
  source: { id: number; title: string };
  cited: string;
  verdict: Exclude<QuotationVerdict, { result: 'matches' }>;
}

export interface FinalCheck {
  marks: CheckedMark[];
  emptyParts: string[];
  emptyPieces: Place[];
  sources: CheckedSource[];
  broken: CheckedCitation[];
  withoutPage: CheckedCitation[];
  quotations: CheckedQuotation[];
  /** Quotations that match, and those whose source has no text to compare. */
  quotationsMatched: number;
  quotationsUnchecked: number;
  /** How many of all of these there are to look at. */
  total: number;
}

interface CitedSource {
  id: number;
  title: string;
  type: string;
  missing: string[];
}

export async function runFinalCheck(
  db: Pool | PoolConnection,
  viewer: Viewer,
  manuscript: ManuscriptRecord,
): Promise<FinalCheck> {
  if (!isAdmin(viewer)) throw new TypeError('The final check is for the author only.');

  // The author's own outline has every section, so it is also its own shape.
  const outline = await listSections(db, manuscript.id, viewer);
  const sections = printedSections(outline, outline);
  const bodies = await readBodies(
    db,
    sections.map((section) => section.itemId),
  );
  const parts = (await listParts(db, manuscript)).filter((part) => part.isOn);

  const texts: { place: Place; body: string }[] = [
    ...parts.flatMap(({ part, body }) =>
      body === null ? [] : [{ place: { title: PART_LABELS[part], item: null }, body }],
    ),
    ...sections.map((section) => ({
      place: { title: section.title, item: { kind: section.kind, id: section.itemId } },
      body: bodies.get(section.itemId) ?? '',
    })),
  ];

  // A timeline prints the footnotes of its events, which are written there.
  const timelines = await resolveTimelineBlocks(
    db,
    texts.flatMap(({ body }) => parseTimelineDirectives(body)),
    viewer,
  );
  const events = new Map([...timelines.values()].flat().map((entry) => [entry.id, entry]));
  for (const { id, title, footnote } of events.values()) {
    if (footnote) texts.push({ place: { title, item: { kind: 'event', id } }, body: footnote });
  }

  const references = texts.flatMap(({ body }) => parseReferences(body));
  const [targets, cited] = await Promise.all([
    resolveTargets(db, references),
    readCitedSources(db, viewer, references),
  ]);

  const check: FinalCheck = {
    marks: texts.flatMap(({ place, body }) =>
      parseMarks(body).map((mark) => ({
        place,
        kind: mark.kind,
        code: mark.code,
        context: markContext(body, mark.index),
      })),
    ),
    emptyParts: parts
      .filter((record) => partState(record, manuscript) === 'empty')
      .map((record) => PART_LABELS[record.part]),
    // A chapter whose text is all in its sections is not empty.
    emptyPieces: sections.flatMap((section, index) =>
      (bodies.get(section.itemId) ?? '').trim() !== '' ||
      (sections[index + 1]?.depth ?? 0) > section.depth
        ? []
        : [{ title: section.title, item: { kind: section.kind, id: section.itemId } }],
    ),
    sources: [...cited.values()]
      .filter((source) => source.missing.length > 0)
      .map(({ id, title, missing }) => ({ id, title, missing }))
      .sort((a, b) => a.title.localeCompare(b.title)),
    broken: [],
    withoutPage: [],
    quotations: [],
    quotationsMatched: 0,
    quotationsUnchecked: 0,
    total: 0,
  };

  // Read once each, and only for sources something here cites.
  const pagesOf = new Map<string, SourcePages | null>();
  const numbered = new Map<string, boolean>();
  for (const [slug, source] of cited) {
    const counts = await countPages(db, viewer, source.id);
    numbered.set(slug, counts.pages === 0 || counts.unnumbered < counts.pages);
    pagesOf.set(
      slug,
      counts.pages === 0 ? null : preparePages(await readPages(db, viewer, source.id)),
    );
  }

  for (const { place, body } of texts) {
    for (const reference of parseReferences(body)) {
      const context = markContext(body, reference.index);
      if (!targets.has(`${targetKind(reference.kind)}:${reference.slug}`)) {
        check.broken.push({ place, context, target: reference.slug });
        continue;
      }
      const source = reference.kind === 'cite' ? cited.get(reference.slug) : undefined;
      if (
        source !== undefined &&
        reference.argument === undefined &&
        isCitedByPage(source.type) &&
        numbered.get(reference.slug) === true
      ) {
        check.withoutPage.push({ place, context, target: source.title });
      }
    }

    for (const quotation of findQuotations(body)) {
      const verdicts = quotation.citations.flatMap(({ slug, locator }) => {
        const pages = pagesOf.get(slug);
        const source = cited.get(slug);
        if (pages === undefined || pages === null || source === undefined) return [];
        return [{ source, locator, verdict: checkQuotation(quotation.passage, locator, pages) }];
      });
      const wrong = verdicts.find(({ verdict }) => verdict.result === 'elsewhere') ?? verdicts[0];
      if (verdicts.some(({ verdict }) => verdict.result === 'matches')) {
        check.quotationsMatched += 1;
      } else if (wrong === undefined || verdicts.length < quotation.citations.length) {
        // One of several sources has no text here, so it may be from that one.
        check.quotationsUnchecked += 1;
      } else if (wrong.verdict.result !== 'matches') {
        check.quotations.push({
          place,
          passage: quotation.passage,
          source: { id: wrong.source.id, title: wrong.source.title },
          cited: wrong.locator ?? '',
          verdict: wrong.verdict,
        });
      }
    }
  }

  check.total =
    check.marks.length +
    check.emptyParts.length +
    check.emptyPieces.length +
    check.sources.length +
    check.broken.length +
    check.withoutPage.length +
    check.quotations.length;
  return check;
}

async function readBodies(
  db: Pool | PoolConnection,
  itemIds: readonly number[],
): Promise<Map<number, string>> {
  if (itemIds.length === 0) return new Map();
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT content_item_id, body_markdown FROM essay_detail
      WHERE content_item_id IN (${itemIds.map(() => '?').join(', ')})`,
    [...itemIds],
  );
  return new Map(rows.map((row) => [Number(row.content_item_id), String(row.body_markdown)]));
}

/** By slug. What a footnote prints, so a government record's fields count. */
async function readCitedSources(
  db: Pool | PoolConnection,
  viewer: Viewer,
  references: readonly ParsedReference[],
): Promise<Map<string, CitedSource>> {
  const slugs = [
    ...new Set(references.filter(({ kind }) => kind === 'cite').map(({ slug }) => slug)),
  ];
  if (slugs.length === 0) return new Map();
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<RowDataPacket>(
    db,
    `SELECT ci.id, ci.slug, ci.title, sd.csl_json, ${governmentSelectColumns('gr')}
       FROM content_item ci
       JOIN source_detail sd ON sd.content_item_id = ci.id
       LEFT JOIN source_government_record gr ON gr.content_item_id = ci.id
      WHERE ci.kind = 'source' AND ${visible.sql}
        AND ci.slug IN (${slugs.map(() => '?').join(', ')})`,
    [...visible.params, ...slugs],
  );
  return new Map(
    rows.map((row) => {
      const csl = citableCsl(parseStoredCslItem(row.csl_json), governmentRecordFromRow(row));
      return [
        String(row.slug),
        {
          id: Number(row.id),
          title: String(row.title),
          type: csl.type,
          missing: missingDetails(csl),
        },
      ];
    }),
  );
}
