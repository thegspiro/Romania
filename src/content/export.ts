/**
 * Exporting the whole corpus into formats that outlive this application.
 *
 * A dissertation is a five-year asset and this is bespoke software. The risk
 * that matters is not a bug -- it is that in 2031 nobody can build a Node 22
 * image or run the migration chain, and the research is trapped in a MySQL
 * dump nobody can open.
 *
 * So the export deliberately produces nothing this application invented:
 *
 *   - prose as **Markdown** with YAML front matter, which any editor opens;
 *   - the bibliography as one **CSL-JSON** array, which Zotero and Pandoc
 *     both read directly;
 *   - the artifact catalogue as **JSON** carrying each file's SHA-256 and
 *     storage key, so the files in a `files-*.tar.gz` backup can be matched
 *     back to the records that describe them.
 *
 * Reference syntax is left exactly as written. `[[person:ion-antonescu]]`
 * is readable as text, keyed to a slug rather than to a database id, and
 * mechanically rewritable later; resolving it here would bake this
 * application's idea of a link into the copy meant to outlive it.
 *
 * Every read goes through a repository and therefore through
 * `visibilityFilter`. The CLI passes an administrator, so a default export
 * contains unpublished research -- which is the point, and why the directory
 * is created 0700 and the README says so.
 */
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { queryRows, type Pool, type PoolConnection } from '../db/pool.js';
import { isAdmin, visibilityFilter, type Viewer } from './visibility.js';
import { listEssays } from './essays.js';
import { withoutPrivateMarks } from './marks.js';
import { listAllSourceLinks } from './source-links.js';
import { listSources } from './sources.js';
import {
  GOVERNMENT_DATE_FIELDS,
  GOVERNMENT_TEXT_FIELDS,
  type GovernmentRecord,
} from './government-records.js';
import { listSourcesWithText, readPages } from './source-text.js';
import { listClaims } from './claims.js';
import { listFinishedMarkNotes, listOpenMarks } from './writing-marks.js';
import { listArtifacts } from './artifacts.js';
import { ENTITY_KINDS, findEntityBySlug, listEntities, type EntityKind } from './entities.js';

/** Repository listings cap at 200; this is the page size to walk them with. */
const PAGE = 200;

export interface ExportSummary {
  directory: string;
  essays: number;
  sources: number;
  artifacts: number;
  artifactFiles: number;
  transcriptions: number;
  entities: Record<EntityKind, number>;
  /** What the viewer could see, so the summary cannot overstate the export. */
  audience: 'admin' | 'public';
}

/**
 * A YAML scalar that cannot terminate the block early.
 *
 * JSON encoding is valid YAML for scalars, which removes any question of a
 * colon, quote or `#` in a title being read as syntax. The same trick the
 * manuscript metadata block uses.
 */
function yamlValue(value: string | number | boolean | null): string {
  return JSON.stringify(value);
}

function frontMatter(fields: [string, string | number | boolean | null][]): string {
  const lines = fields
    .filter(([, value]) => value !== null && value !== '')
    .map(([key, value]) => `${key}: ${yamlValue(value)}`);
  return ['---', ...lines, '---'].join('\n');
}

function day(value: Date | null): string | null {
  return value === null ? null : value.toISOString().slice(0, 10);
}

/**
 * A slug is already `[a-z0-9-]{1,190}`, so it cannot traverse or collide with
 * a reserved name. Asserted rather than assumed: this value becomes a path.
 */
function safeSlug(slug: string): string {
  if (!/^[a-z0-9-]{1,190}$/.test(slug)) {
    throw new Error(`Refusing to write a file for an unexpected slug: ${JSON.stringify(slug)}`);
  }
  return slug;
}

async function writeUtf8(path: string, contents: string): Promise<void> {
  await writeFile(path, contents.endsWith('\n') ? contents : `${contents}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/** A public export was asked for in a directory that already holds something. */
export class ExportDirectoryError extends Error {
  constructor(directory: string) {
    super(
      `${directory} is not empty. A public export needs a new or empty directory, so that ` +
        'nothing left from an earlier export goes out with it.',
    );
    this.name = 'ExportDirectoryError';
  }
}

async function holdsFiles(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function exportCorpus(
  pool: Pool,
  viewer: Viewer,
  directory: string,
): Promise<ExportSummary> {
  // Nothing is ever removed from a directory, so what an earlier export left
  // there would go out with this one: private links, or an essay that has been
  // withdrawn since.
  if (!isAdmin(viewer) && (await holdsFiles(directory))) {
    throw new ExportDirectoryError(directory);
  }

  // 0700 because a default export holds unpublished research about named
  // people. The umask could widen a later mkdir, so every directory says it.
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const essays = await exportEssays(pool, viewer, directory);
  const sources = await exportSources(pool, viewer, directory);
  const { records, files, transcriptions } = await exportArtifacts(pool, viewer, directory);
  const entities = await exportEntities(pool, viewer, directory);

  const summary: ExportSummary = {
    directory,
    essays,
    sources,
    artifacts: records,
    artifactFiles: files,
    transcriptions,
    entities,
    audience: viewer.kind === 'admin' ? 'admin' : 'public',
  };

  await writeUtf8(
    join(directory, 'manifest.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        // The format this export is written in, not the application's version.
        // A reader in 2031 needs to know how to interpret the layout, not what
        // produced it.
        formatVersion: 1,
        ...summary,
      },
      null,
      2,
    ),
  );

  await writeUtf8(join(directory, 'README.md'), readme(summary));
  return summary;
}

async function exportEssays(pool: Pool, viewer: Viewer, directory: string): Promise<number> {
  const target = join(directory, 'essays');
  await mkdir(target, { recursive: true, mode: 0o700 });

  let written = 0;
  for (let offset = 0; ; offset += PAGE) {
    const { items } = await listEssays(pool, viewer, { limit: PAGE, offset });
    if (items.length === 0) break;

    for (const essay of items) {
      const header = frontMatter([
        ['title', essay.title],
        ['title_original', essay.titleOriginal],
        ['slug', essay.slug],
        ['language', essay.language],
        ['status', essay.status],
        ['visibility', essay.visibility],
        ['summary', essay.summary],
        ['word_count', essay.wordCount],
        ['published', day(essay.publishedAt)],
        ['updated', day(essay.updatedAt)],
      ]);
      // The body verbatim, reference syntax and all. It is readable as text
      // and keyed to slugs, so it survives without this application.
      await writeUtf8(
        join(target, `${safeSlug(essay.slug)}.md`),
        `${header}\n\n${proseFor(viewer, essay.bodyMarkdown)}`,
      );
      written += 1;
    }
    if (items.length < PAGE) break;
  }
  if (isAdmin(viewer)) {
    const marks = (await listOpenMarks(pool, viewer)).map((mark) => ({
      piece: `${mark.itemKind}:${mark.slug}`,
      mark: mark.kind,
      code: mark.code,
      note: mark.note,
      after: mark.context,
    }));
    const finished = (await listFinishedMarkNotes(pool, viewer)).map((mark) => ({
      piece: `${mark.itemKind}:${mark.slug}`,
      mark: 'finished',
      code: mark.code,
      note: mark.note,
      after: null,
    }));
    await writeUtf8(join(target, 'marks.json'), JSON.stringify([...marks, ...finished], null, 2));
    const claims = (await listClaims(pool, viewer)).map((claim) => ({
      claim: claim.wording,
      code: claim.code,
      note: claim.note,
      madeIn: claim.places.map(({ title, context }) => ({ title, after: context })),
      sources: claim.sources.map(({ slug, title, position, pages, note }) => ({
        source: slug,
        title,
        position,
        pages,
        note,
      })),
    }));
    await writeUtf8(join(target, 'claims.json'), JSON.stringify(claims, null, 2));
  }
  return written;
}

/**
 * The bibliography as one CSL-JSON array.
 *
 * One file rather than one per source because CSL-JSON's unit of exchange is
 * an array: this drops straight into Zotero's importer and into Pandoc's
 * `--bibliography`, which is the whole point of storing it this way.
 */
function governmentExport(record: GovernmentRecord | null): Record<string, string | null> | null {
  if (record === null) return null;
  const out: Record<string, string | null> = {};
  for (const entry of GOVERNMENT_TEXT_FIELDS) out[entry.column] = record[entry.field];
  for (const entry of GOVERNMENT_DATE_FIELDS) out[entry.column] = record[entry.field];
  return out;
}

/**
 * The text of each source, one file each, with the printed page above each
 * page. Never in a public export: it is mostly other people's published work.
 */
async function exportSourceTexts(pool: Pool, viewer: Viewer, directory: string): Promise<void> {
  const sources = await listSourcesWithText(pool, viewer);
  if (sources.length === 0) return;
  const target = join(directory, 'texts');
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const source of sources) {
    const pages = await readPages(pool, viewer, source.id);
    const text = pages
      .map(
        (page) =>
          `[${page.label === '' ? 'unnumbered page' : `page ${page.label}`}]\n\n${page.body}`,
      )
      .join('\n\n');
    await writeUtf8(join(target, `${safeSlug(source.slug)}.txt`), `${source.title}\n\n${text}\n`);
  }
}

async function exportSources(pool: Pool, viewer: Viewer, directory: string): Promise<number> {
  const target = join(directory, 'sources');
  await mkdir(target, { recursive: true, mode: 0o700 });

  const items: unknown[] = [];
  const provenance: Record<string, unknown>[] = [];

  for (let offset = 0; ; offset += PAGE) {
    const page = await listSources(pool, viewer, { limit: PAGE, offset });
    if (page.items.length === 0) break;

    for (const source of page.items) {
      // The citation key is the slug, as everywhere else, so a [[cite:x]] in
      // exported prose and the entry here still name the same work.
      // `citableCsl` rather than the stored record, so a Pandoc run over this
      // file prints the same footnote for a government record as the site
      // does. It is still plain CSL-JSON.
      const csl = { ...source.citableCsl, id: source.slug };
      // The editor promises that private notes are never shown publicly, and
      // the note lives in the CSL record as well as in its own column.
      if (!isAdmin(viewer)) delete csl.note;
      const notes = isAdmin(viewer) ? source.notes : null;
      items.push(csl);

      // Archive, call number and the operator's notes are what make a record
      // findable again in a reading room. CSL carries the first two; `notes`
      // has no CSL home at all, so the provenance file keeps them together
      // rather than losing the one CSL cannot express.
      if (
        source.archive !== null ||
        source.archiveLocation !== null ||
        source.callNumber !== null ||
        notes !== null ||
        source.fileObjectId !== null ||
        source.government !== null
      ) {
        provenance.push({
          id: source.slug,
          title: source.title,
          archive: source.archive,
          archive_location: source.archiveLocation,
          call_number: source.callNumber,
          accessed_on: source.accessedOn,
          notes,
          // CREST, FOIA, cable, FRUS and NARA identifiers have no CSL home
          // either. Keyed by the column names, which say what each one is.
          government_record: governmentExport(source.government),
          // The scan of the work itself, if one is attached. Named the same
          // way the artifact catalogue names its files, so one reader of this
          // export learns one convention.
          file:
            source.fileObjectId === null
              ? null
              : {
                  original_filename: source.originalFilename,
                  mime_type: source.mimeType,
                  byte_size: source.byteSize,
                },
        });
      }
    }
    if (page.items.length < PAGE) break;
  }

  await writeUtf8(join(target, 'references.json'), JSON.stringify(items, null, 2));
  await writeUtf8(join(target, 'provenance.json'), JSON.stringify(provenance, null, 2));
  // Working notes about where to look, like `notes` above: a public export
  // does not carry them even when both ends are published.
  if (isAdmin(viewer)) {
    await exportSourceTexts(pool, viewer, target);
    const links = await listAllSourceLinks(pool, viewer);
    await writeUtf8(join(target, 'links.json'), JSON.stringify(links, null, 2));
  }
  return items.length;
}

/** Marks and all in a private copy. A public one says what the page says. */
function proseFor(viewer: Viewer, markdown: string): string {
  return isAdmin(viewer) ? markdown : withoutPrivateMarks(markdown);
}

interface ArtifactFileRow extends RowDataPacket {
  id: number;
  slug: string;
  sha256: string | null;
  storage_key: string | null;
}

/**
 * Storage keys and hashes for the artifacts the viewer may see.
 *
 * `ArtifactRecord` carries neither, because no page needs them -- file bytes
 * are served through a route that re-checks visibility, never by path. An
 * export does need them: without the key there is no way to match a record to
 * its file inside a `files-*.tar.gz`. Read here with `visibilityFilter`
 * applied like every other read path.
 */
async function artifactFileKeys(
  db: Pool | PoolConnection,
  viewer: Viewer,
): Promise<Map<number, { sha256: string; storageKey: string }>> {
  const visible = visibilityFilter(viewer, 'ci');
  const rows = await queryRows<ArtifactFileRow>(
    db,
    `SELECT ci.id, ci.slug, fo.sha256, fo.storage_key
       FROM content_item ci
       JOIN artifact_detail ad ON ad.content_item_id = ci.id
       LEFT JOIN file_object fo ON fo.id = ad.file_object_id
      WHERE ci.kind = 'artifact' AND ${visible.sql}`,
    visible.params,
  );

  const keys = new Map<number, { sha256: string; storageKey: string }>();
  for (const row of rows) {
    if (row.sha256 === null || row.storage_key === null) continue;
    keys.set(Number(row.id), { sha256: String(row.sha256), storageKey: String(row.storage_key) });
  }
  return keys;
}

async function exportArtifacts(
  pool: Pool,
  viewer: Viewer,
  directory: string,
): Promise<{ records: number; files: number; transcriptions: number }> {
  const target = join(directory, 'artifacts');
  await mkdir(target, { recursive: true, mode: 0o700 });

  const keys = await artifactFileKeys(pool, viewer);
  const catalogue: Record<string, unknown>[] = [];
  let files = 0;
  let transcriptions = 0;

  for (let offset = 0; ; offset += PAGE) {
    const page = await listArtifacts(pool, viewer, { limit: PAGE, offset });
    if (page.items.length === 0) break;

    for (const artifact of page.items) {
      const file = keys.get(artifact.id);
      if (file !== undefined) files += 1;

      // A transcription is prose and can be long, so it goes beside the
      // catalogue as Markdown rather than inside a JSON string -- the same
      // shape an essay takes, so a reader of this export learns one
      // convention rather than two.
      const hasText = artifact.transcription !== null && artifact.transcription.trim() !== '';
      if (hasText) {
        transcriptions += 1;
        const header = frontMatter([
          ['title', artifact.title],
          ['slug', artifact.slug],
          ['kind', 'artifact'],
          ['language', artifact.transcriptionLanguage],
          ['visibility', artifact.visibility],
          ['repository', artifact.repositoryName],
          ['date_created', artifact.dateCreated],
        ]);
        await writeUtf8(
          join(target, `${safeSlug(artifact.slug)}.md`),
          `${header}\n\n${proseFor(viewer, artifact.transcription ?? '')}`,
        );
      }

      catalogue.push({
        slug: artifact.slug,
        title: artifact.title,
        title_original: artifact.titleOriginal,
        summary: artifact.summary,
        visibility: artifact.visibility,
        provenance: artifact.provenance,
        repository: artifact.repositoryName,
        physical_location: artifact.physicalLocation,
        date_created: artifact.dateCreated,
        credit_line: artifact.creditLine,
        rights: artifact.rightsStatement,
        transcription_file: hasText ? `${artifact.slug}.md` : null,
        file:
          file === undefined
            ? null
            : {
                original_filename: artifact.originalFilename,
                mime_type: artifact.mimeType,
                byte_size: artifact.byteSize,
                sha256: file.sha256,
                // Relative to STORAGE_ROOT, which is the `files/` prefix
                // inside a files-*.tar.gz archive.
                storage_key: file.storageKey,
              },
      });
    }
    if (page.items.length < PAGE) break;
  }

  await writeUtf8(join(target, 'artifacts.json'), JSON.stringify(catalogue, null, 2));
  return { records: catalogue.length, files, transcriptions };
}

async function exportEntities(
  pool: Pool,
  viewer: Viewer,
  directory: string,
): Promise<Record<EntityKind, number>> {
  const counts = { person: 0, organization: 0, place: 0, event: 0 };

  for (const kind of ENTITY_KINDS) {
    const target = join(directory, 'entities', kind);
    await mkdir(target, { recursive: true, mode: 0o700 });

    for (let offset = 0; ; offset += PAGE) {
      const { items } = await listEntities(pool, kind, viewer, { limit: PAGE, offset });
      if (items.length === 0) break;

      for (const entity of items) {
        // The listing carries no detail columns, and the detail is most of
        // what a person or a place *is*. One read each is affordable for a
        // command that runs at most daily.
        const full = await findEntityBySlug(pool, kind, entity.slug, viewer);
        if (full === null) continue;

        const detail: [string, string | number | boolean | null][] = Object.entries(
          full.detail,
        ).map(([key, value]) => [
          key,
          (key === 'biography' || key === 'bodyMarkdown') && typeof value === 'string'
            ? proseFor(viewer, value)
            : value,
        ]);

        const header = frontMatter([
          ['title', full.title],
          ['title_original', full.titleOriginal],
          ['slug', full.slug],
          ['kind', kind],
          ['language', full.language],
          ['visibility', full.visibility],
          ['updated', day(full.updatedAt)],
          ...detail,
        ]);

        await writeUtf8(
          join(target, `${safeSlug(full.slug)}.md`),
          `${header}\n\n${full.summary ?? ''}`,
        );
        counts[kind] += 1;
      }
      if (items.length < PAGE) break;
    }
  }

  return counts;
}

/** Only a private export has these files, so only its README names them. */
const PRIVATE_ROWS =
  '\n| `essays/marks.json`        | What is still unfinished: marks in the text and the private notes on them, and the notes of finished ones |' +
  '\n| `essays/claims.json`       | Your claims, where each is made, and which sources agree or disagree; the code is the one after `my-claim:` in the text |' +
  '\n| `sources/texts/*.txt`      | The text of each source that has one, page by page. Mostly other authors’ published work: do not pass it on |' +
  '\n| `sources/links.json`       | Sources kept with a chapter, or linked to a person, organization, place or event; "hidden" means marked not relevant to that chapter |';

function readme(summary: ExportSummary): string {
  return `# Corpus export

Written by \`admin export\` on ${new Date().toISOString().slice(0, 10)}.

This directory is a copy of the research in formats that do not need the
application that produced them.

| Path                       | What it is                                            |
| -------------------------- | ----------------------------------------------------- |
| \`essays/*.md\`              | Prose, Markdown with YAML front matter                |
| \`sources/references.json\`  | The bibliography as CSL-JSON — import into Zotero, or pass to Pandoc with \`--bibliography\` |
| \`sources/provenance.json\`  | Archive and call number${summary.audience === 'admin' ? ', and private notes' : ''}, which CSL cannot carry |${summary.audience === 'admin' ? PRIVATE_ROWS : ''}
| \`entities/<kind>/*.md\`     | People, organizations, places and events              |
| \`artifacts/artifacts.json\` | The artifact catalogue, with each file's SHA-256 and storage key |
| \`artifacts/*.md\`           | Transcriptions, where one has been typed               |
| \`manifest.json\`            | Counts and the format version                         |

Artifact *files* are not in here. They are in the \`files-*.tar.gz\` written by
the same backup: each record's \`storage_key\` is the path inside that archive,
under \`files/\`, and \`sha256\` identifies the bytes independently of the path.

Prose keeps its reference syntax — \`[[person:ion-antonescu|Antonescu]]\` for a
mention, \`[[cite:hooligan-year|45-47]]\` for a citation. Both are keyed to the
slug in the front matter of the file they name, so they can be rewritten
mechanically for another tool, or read as they are.

${
  summary.audience === 'admin'
    ? `**This export contains unpublished material.** It was written for an
administrator, so it holds every item regardless of visibility, including
research about named people that has not been published. The directory is
created \`0700\`. Treat it as you would the database.`
    : `This export was written for an anonymous reader, so it contains only
material that was already published.`
}
`;
}
