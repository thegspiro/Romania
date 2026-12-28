/**
 * Bringing in a Word document, from the web service's side.
 *
 * `worker/jobs/word_import.py` reads the file and proposes pieces; nothing in
 * the corpus changes until the operator confirms, and then everything is
 * created in one transaction. Until then the draft exists only on its
 * `word_import` row, which no public read touches.
 *
 * The worker leaves two kinds of decision in the text as slots: whether a
 * quotation with no citation gets a "source needed" mark, and whether a note
 * in square brackets becomes a "come back" mark. `fillSlots` settles them.
 */
import type { RowDataPacket } from 'mysql2/promise';
import { execute, queryOne, queryRows, withTransaction, type Pool } from '../db/pool.js';
import { createEssayIn } from './essays.js';
import {
  addSectionIn,
  createManuscriptIn,
  type SectionRole,
  type WordTarget,
} from './manuscripts.js';
import { newMarkCode, saveMarkNote } from './writing-marks.js';

/** What the MEDIUMBLOB column holds, less room for the rest of the packet. */
export const MAX_WORD_BYTES = 15 * 1024 * 1024;

export type ImportState = 'pending' | 'ready' | 'failed' | 'imported';

/** Where a piece goes. `join` adds it to the end of the piece before it. */
export const PLACES = ['chapter', 'section', 'subsection', 'join', 'outside', 'skip'] as const;
export type Place = (typeof PLACES)[number];

export interface Slot {
  /** `indented` is a passage set in without quotation marks. */
  kind: 'quote' | 'indented' | 'note';
  text: string;
  ticked: boolean;
}

export interface ProposedPiece {
  title: string;
  place: Place;
  role: SectionRole;
  body: string;
  words: number;
  titleWords: number;
  target: WordTarget | null;
  slots: Slot[];
}

export interface Proposal {
  pieces: ProposedPiece[];
  documentWords: number;
  images: number;
  footnotes: number;
}

export interface PieceChoice {
  title: string;
  place: Place;
  /** Pieces are taken in this order; equal numbers keep the document's. */
  order: number;
  /** Which of the piece's slots are ticked, by index. */
  ticked: number[];
}

export interface ImportChoices {
  pieces: PieceChoice[];
  /** An existing manuscript, `new`, or `none` to leave the pieces unplaced. */
  destination: string;
  manuscriptTitle: string;
}

export interface WordImportSummary {
  id: number;
  filename: string;
  state: ImportState;
  error: string | null;
  manuscriptId: number | null;
  pieceCount: number;
  createdAt: Date;
}

export interface WordImport extends WordImportSummary {
  proposal: Proposal | null;
  choices: ImportChoices;
}

// --- Reading what is stored ------------------------------------------------

const ROLES: readonly SectionRole[] = ['front_matter', 'body', 'appendix', 'back_matter'];

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** mysql2 hands a JSON column back parsed, and a driver option can change that. */
function parseColumn(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

function toProposal(value: unknown): Proposal | null {
  const stored = asRecord(parseColumn(value));
  if (!Array.isArray(stored.pieces)) return null;
  return {
    documentWords: Number(stored.documentWords ?? 0),
    images: Number(stored.images ?? 0),
    footnotes: Number(stored.footnotes ?? 0),
    pieces: stored.pieces.map((entry): ProposedPiece => {
      const piece = asRecord(entry);
      const low = Number(piece.targetLow ?? 0);
      const high = Number(piece.targetHigh ?? 0);
      return {
        title: asText(piece.title),
        place: PLACES.find((place) => place === piece.place) ?? 'section',
        role: ROLES.find((role) => role === piece.role) ?? 'body',
        body: asText(piece.body),
        words: Number(piece.words ?? 0),
        titleWords: Number(piece.titleWords ?? 0),
        target: high > 0 ? { low: low > 0 ? low : high, high } : null,
        slots: (Array.isArray(piece.slots) ? piece.slots : []).map((found): Slot => {
          const slot = asRecord(found);
          return {
            kind: slot.kind === 'note' || slot.kind === 'indented' ? slot.kind : 'quote',
            text: asText(slot.text),
            ticked: slot.ticked === true,
          };
        }),
      };
    }),
  };
}

/** The proposal as it stands, before the operator has changed anything. */
export function defaultChoices(proposal: Proposal): ImportChoices {
  return {
    destination: 'new',
    manuscriptTitle: '',
    pieces: proposal.pieces.map((piece, index) => ({
      title: piece.title,
      place: piece.place,
      order: (index + 1) * 10,
      ticked: piece.slots.flatMap((slot, at) => (slot.ticked ? [at] : [])),
    })),
  };
}

function toChoices(value: unknown, proposal: Proposal | null): ImportChoices {
  const fallback = defaultChoices(
    proposal ?? { pieces: [], documentWords: 0, images: 0, footnotes: 0 },
  );
  if (value === null || value === undefined) return fallback;
  const stored = parseColumn(value) as ImportChoices;
  // Written by this module, about this same proposal.
  return stored.pieces.length === fallback.pieces.length ? stored : fallback;
}

const SUMMARY = `id, original_filename, state, error, manuscript_item_id, piece_count, created_at`;

function toSummary(row: RowDataPacket): WordImportSummary {
  return {
    id: Number(row.id),
    filename: String(row.original_filename),
    state: row.state as ImportState,
    error: (row.error as string | null) ?? null,
    manuscriptId: row.manuscript_item_id === null ? null : Number(row.manuscript_item_id),
    pieceCount: Number(row.piece_count),
    createdAt: row.created_at as Date,
  };
}

export async function listImports(pool: Pool): Promise<WordImportSummary[]> {
  const rows = await queryRows<RowDataPacket>(
    pool,
    `SELECT ${SUMMARY} FROM word_import ORDER BY id DESC LIMIT 50`,
  );
  return rows.map(toSummary);
}

export async function findImport(pool: Pool, id: number): Promise<WordImport | null> {
  const row = await queryOne<RowDataPacket>(
    pool,
    `SELECT ${SUMMARY}, proposal, choices FROM word_import WHERE id = ?`,
    [id],
  );
  if (row === null) return null;
  const proposal = toProposal(row.proposal);
  return { ...toSummary(row), proposal, choices: toChoices(row.choices, proposal) };
}

// --- Changing it -----------------------------------------------------------

export async function requestImport(
  pool: Pool,
  file: { filename: string; contents: Buffer },
): Promise<number> {
  return withTransaction(pool, async (connection) => {
    const inserted = await execute(
      connection,
      'INSERT INTO word_import (original_filename, document) VALUES (?, ?)',
      [file.filename.slice(0, 255), file.contents],
    );
    await execute(
      connection,
      `INSERT INTO job (kind, payload) VALUES ('word.import', CAST(? AS JSON))`,
      [JSON.stringify({ importId: inserted.insertId })],
    );
    return inserted.insertId;
  });
}

export async function saveChoices(pool: Pool, id: number, choices: ImportChoices): Promise<void> {
  await execute(
    pool,
    `UPDATE word_import SET choices = CAST(? AS JSON) WHERE id = ? AND state = 'ready'`,
    [JSON.stringify(choices), id],
  );
}

export async function discardImport(pool: Pool, id: number): Promise<boolean> {
  const result = await execute(pool, 'DELETE FROM word_import WHERE id = ?', [id]);
  return result.affectedRows > 0;
}

// --- Creating the pieces ---------------------------------------------------

const SLOT = /\uE000(\d+)(?:\uE002([^\uE001]*))?\uE001/g;

/** Settles every slot in a body, giving each ticked one a mark. */
export function fillSlots(
  body: string,
  slots: readonly Slot[],
  ticked: ReadonlySet<number>,
  newCode: () => string,
): { markdown: string; notes: { code: string; note: string }[] } {
  const notes: { code: string; note: string }[] = [];
  const markdown = body.replace(SLOT, (_whole, digits: string, text: string | undefined) => {
    const index = Number(digits);
    const slot = slots[index];
    if (slot === undefined || !ticked.has(index)) return text ?? '';
    const code = newCode();
    if (slot.kind !== 'note') return ` [[source-needed:${code}]]`;
    notes.push({ code, note: slot.text });
    return `[[come-back:${code}]]`;
  });
  return { markdown, notes };
}

export interface PlannedPiece {
  title: string;
  markdown: string;
  notes: { code: string; note: string }[];
  /** Null for a piece kept outside the dissertation. */
  depth: number | null;
  role: SectionRole;
  target: WordTarget | null;
}

const DEPTH: Readonly<Partial<Record<Place, number>>> = { chapter: 0, section: 1, subsection: 2 };

/** What confirming would create, in order. */
export function planImport(
  proposal: Proposal,
  choices: ImportChoices,
  newCode: () => string = newMarkCode,
): PlannedPiece[] {
  const planned: PlannedPiece[] = [];
  let role: SectionRole = 'body';

  const ordered = proposal.pieces
    .map((piece, index) => ({ piece, choice: choices.pieces[index]! }))
    .sort((a, b) => a.choice.order - b.choice.order);

  for (const { piece, choice } of ordered) {
    if (choice.place === 'skip') continue;
    const { markdown, notes } = fillSlots(piece.body, piece.slots, new Set(choice.ticked), newCode);
    const title = choice.title.trim() === '' ? piece.title : choice.title.trim();

    const last = planned.at(-1);
    if (choice.place === 'join' && last !== undefined) {
      last.markdown = [last.markdown, `## ${title}`, markdown]
        .filter((part) => part !== '')
        .join('\n\n');
      last.notes.push(...notes);
      continue;
    }

    // What sits under an appendix is part of it, wherever else it came from.
    const depth = DEPTH[choice.place] ?? (choice.place === 'join' ? 0 : null);
    if (depth === 0) role = piece.role;
    planned.push({
      title,
      markdown,
      notes,
      depth,
      role: piece.role === 'body' && depth !== null ? role : piece.role,
      target: piece.target,
    });
  }
  return planned;
}

export type CreateOutcome =
  | { ok: true; manuscriptId: number | null; created: number }
  | { ok: false; reason: 'not_ready' | 'nothing_chosen' | 'unknown_manuscript' };

/**
 * Creates the pieces, private, and places them after whatever the manuscript
 * already holds. All of it or none.
 */
export async function createFromImport(
  pool: Pool,
  id: number,
  choices: ImportChoices,
): Promise<CreateOutcome> {
  return withTransaction(pool, async (connection): Promise<CreateOutcome> => {
    // The lock is what makes a second press of the button wait, and then find
    // nothing left to do.
    const row = await queryOne<RowDataPacket>(
      connection,
      'SELECT state, original_filename, proposal FROM word_import WHERE id = ? FOR UPDATE',
      [id],
    );
    const proposal = row === null ? null : toProposal(row.proposal);
    if (row === null || row.state !== 'ready' || proposal === null) {
      return { ok: false, reason: 'not_ready' };
    }

    const planned = planImport(proposal, choices);
    if (planned.length === 0) return { ok: false, reason: 'nothing_chosen' };

    let manuscriptId: number | null = null;
    if (choices.destination === 'new') {
      const fromFile = String(row.original_filename).replace(/\.docx$/i, '');
      manuscriptId = await createManuscriptIn(connection, {
        title: choices.manuscriptTitle.trim() || fromFile || 'Imported document',
        subtitle: '',
        summary: '',
        visibility: 'private',
        noindex: false,
        authorName: '',
        degree: '',
        institution: '',
        submittedOn: '',
        abstractMarkdown: '',
        acknowledgementsMarkdown: '',
        // The headings of a draft usually carry their own numbers.
        numberSections: false,
      });
    } else if (choices.destination !== 'none') {
      const found = await queryOne<RowDataPacket & { id: number }>(
        connection,
        `SELECT id FROM content_item WHERE id = ? AND kind = 'manuscript'`,
        [Number(choices.destination) || 0],
      );
      if (found === null) return { ok: false, reason: 'unknown_manuscript' };
      manuscriptId = Number(found.id);
    }

    for (const piece of planned) {
      const essay = await createEssayIn(connection, {
        title: piece.title,
        titleOriginal: '',
        language: '',
        summary: '',
        visibility: 'private',
        noindex: false,
        bodyMarkdown: piece.markdown,
        status: 'draft',
      });
      for (const { code, note } of piece.notes) {
        await saveMarkNote(connection, essay.id, code, note);
      }
      if (manuscriptId !== null && piece.depth !== null) {
        await addSectionIn(connection, manuscriptId, essay.id, {
          depth: piece.depth,
          role: piece.role,
          wordTarget: piece.target,
        });
      }
    }

    // The draft now lives in its pieces; a second copy here would only be one
    // more place an unpublished text sits.
    await execute(
      connection,
      `UPDATE word_import
          SET state = 'imported', proposal = NULL, choices = NULL, document = NULL,
              manuscript_item_id = ?, piece_count = ?
        WHERE id = ?`,
      [manuscriptId, planned.length, id],
    );
    return { ok: true, manuscriptId, created: planned.length };
  });
}
