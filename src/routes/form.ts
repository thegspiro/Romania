/**
 * Reading HTML form submissions.
 *
 * Request bodies arrive as `unknown`. Every field is read through these
 * helpers, which narrow explicitly rather than casting, so a missing or
 * hostile field becomes an empty string instead of `undefined` propagating
 * into a query.
 */
import type { FastifyRequest } from 'fastify';
import { LANGUAGE_MAX_LENGTH } from '../content/languages.js';
import { notFound } from '../http/errors.js';

export function readString(body: unknown, field: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[field];
  return typeof value === 'string' ? value : '';
}

export function readCheckbox(body: unknown, field: string): boolean {
  const value = (body as Record<string, unknown> | undefined)?.[field];
  return value === 'on' || value === 'true' || value === '1';
}

export function readInteger(body: unknown, field: string, fallback: number): number {
  const parsed = Number(readString(body, field));
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

/**
 * A language from one of the dropdowns.
 *
 * Not checked against the list, because an import may have stored a value the
 * list does not have; only one the column cannot hold is refused.
 */
export function readLanguage(body: unknown, field: string, errors: string[]): string {
  const language = readString(body, field).trim();
  if (language.length > LANGUAGE_MAX_LENGTH) errors.push('Choose a language from the list.');
  return language;
}

/**
 * The query string a paging link must carry, minus `page` itself.
 *
 * A listing's filters live in the query string, so a "Next" link that does not
 * repeat them silently returns an unfiltered page under a filter form still
 * showing the old values. Blank and undefined values are dropped so the link
 * stays short, and every value is encoded.
 *
 * Returns '' when nothing is filtered, which is what the pagination macro
 * treats as "no extra parameters".
 */
export function filterQuery(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.trim() !== '') search.set(key, value);
  }
  return search.toString();
}

/** Reads a positive integer route parameter, 404ing on anything else. */
export function parseId(request: FastifyRequest, parameter = 'id'): number {
  const raw = (request.params as Record<string, string | undefined>)[parameter] ?? '';
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound(`invalid ${parameter} "${raw}"`);
  return id;
}

/**
 * Reads a slug route parameter.
 *
 * Slugs are produced by `slugify`, so anything outside that alphabet cannot
 * name a real row and is refused before it reaches SQL.
 */
export function parseSlug(request: FastifyRequest, parameter = 'slug'): string {
  const slug = (request.params as Record<string, string | undefined>)[parameter] ?? '';
  if (!/^[a-z0-9-]{1,190}$/.test(slug)) throw notFound(`invalid slug "${slug}"`);
  return slug;
}

/** Where each kind of piece is edited. */
const EDITOR_PATHS: Readonly<Record<string, string>> = Object.freeze({
  essay: 'essays',
  artifact: 'artifacts',
  person: 'people',
  organization: 'organizations',
  place: 'places',
  event: 'events',
});

/** Where the operator edits an item. */
export function editorHref(kind: string, id: number): string {
  return `/admin/${EDITOR_PATHS[kind] ?? 'essays'}/${id}/edit`;
}

export type Flash = { kind: 'success' | 'error' | 'info'; text: string };

/**
 * Messages addressed by code.
 *
 * Redirects carry a code, never text, so nothing from a query string is ever
 * rendered into a page.
 */
export const FLASH_MESSAGES: Readonly<Record<string, Flash>> = Object.freeze({
  source_created: { kind: 'success', text: 'Source created.' },
  source_updated: { kind: 'success', text: 'Source updated.' },
  source_deleted: { kind: 'success', text: 'Source deleted.' },
  source_file_attached: {
    kind: 'success',
    text: 'File attached. Derivatives are being generated.',
  },
  source_file_detached: {
    kind: 'success',
    text: 'File unlinked from this source. The file itself was not deleted.',
  },
  source_file_rejected: {
    kind: 'error',
    text: 'That file was rejected: it is either too large or not a type this site accepts.',
  },
  source_published: { kind: 'success', text: 'Source is now public.' },
  source_unpublished: { kind: 'success', text: 'Source is now private.' },
  zotero_queued: {
    kind: 'success',
    text: 'Zotero sync queued. Refresh in a moment for the result.',
  },
  zotero_already_queued: {
    kind: 'info',
    text: 'A Zotero sync is already waiting to run.',
  },
  zotero_unconfigured: {
    kind: 'error',
    text: 'Set ZOTERO_LIBRARY_ID and ZOTERO_API_KEY before syncing a library.',
  },
  source_cited: {
    kind: 'error',
    text: 'This source is still cited or linked in your text, so it was not deleted. “Cited by” below lists each place.',
  },
  source_claimed: {
    kind: 'error',
    text: 'This source is recorded on one of your claims, so it was not deleted. Remove it from the claim first; “Your claims” below lists them.',
  },
  claim_saved: { kind: 'success', text: 'Claim saved.' },
  claim_deleted: { kind: 'success', text: 'Claim deleted.' },
  claim_in_text: {
    kind: 'error',
    text: 'That claim is still made in your text, so it was not deleted. Take it out of the text and save, then delete it here.',
  },
  claim_unworded: { kind: 'error', text: 'A claim needs some words. Nothing was changed.' },
  claim_source_saved: { kind: 'success', text: 'Source saved with this claim.' },
  claim_source_there: {
    kind: 'error',
    text: 'That source is already on this claim, so nothing was changed. Edit it where it is listed.',
  },
  claim_source_removed: { kind: 'success', text: 'Source removed from this claim.' },
  claim_source_invalid: {
    kind: 'error',
    text: 'That source was not saved. Choose one from the list and say where it stands.',
  },
  passkey_revoked: { kind: 'success', text: 'Passkey removed.' },
  passkey_last: {
    kind: 'error',
    text: 'That is your only passkey. Register another before removing this one.',
  },

  entity_created: { kind: 'success', text: 'Created.' },
  entity_updated: { kind: 'success', text: 'Saved.' },
  entity_deleted: { kind: 'success', text: 'Deleted.' },
  entity_published: { kind: 'success', text: 'Now public.' },
  entity_unpublished: { kind: 'success', text: 'Now private.' },
  entity_referenced: {
    kind: 'error',
    text: 'Your writing still refers to this, so it was not deleted. Remove those references first.',
  },

  source_linked: { kind: 'success', text: 'Link saved.' },
  source_unlinked: { kind: 'success', text: 'Link removed.' },
  source_link_invalid: {
    kind: 'error',
    text: 'That could not be linked. Choose an existing item from the list.',
  },
  relationship_added: { kind: 'success', text: 'Relationship added.' },
  relationship_removed: { kind: 'success', text: 'Relationship removed.' },
  relationship_duplicate: {
    kind: 'error',
    text: 'That relationship already exists with the same role and period.',
  },
  relationship_role_long: {
    kind: 'error',
    text: 'That role or position is too long (255 characters maximum).',
  },
  relationship_invalid: { kind: 'error', text: 'Choose a different item and a relationship type.' },
  relationship_date_unread: {
    kind: 'error',
    text: 'Nothing was added, because a date could not be read. Write it as 1940, September 1940 or 6 September 1940.',
  },
  relationship_kind_mismatch: {
    kind: 'error',
    text: 'That relationship type does not connect those two kinds of item. The list of relationships shows what each one accepts.',
  },
  vocabulary_saved: { kind: 'success', text: 'Relationship type saved.' },
  relationship_published: { kind: 'success', text: 'Relationship is now public.' },
  relationship_unpublished: { kind: 'success', text: 'Relationship is now private.' },

  essay_created: { kind: 'success', text: 'Essay created.' },
  essay_updated: { kind: 'success', text: 'Essay saved.' },
  draft_discarded: {
    kind: 'success',
    text: 'Working copy discarded. This is the last saved version.',
  },
  draft_changed: {
    kind: 'error',
    text: 'The working copy changed in another window, so it was not discarded. Here it is as it stands.',
  },
  essay_deleted: { kind: 'success', text: 'Essay deleted.' },
  comment_added: { kind: 'success', text: 'Your comment was sent to the author.' },
  share_issued: {
    kind: 'success',
    text: 'Link created. Copy it now — it is shown once and cannot be recovered.',
  },
  share_revoked: {
    kind: 'success',
    text: 'Link revoked. It stops working on the next request.',
  },
  comment_resolved: { kind: 'success', text: 'Comment marked as dealt with.' },
  comment_reopened: { kind: 'success', text: 'Comment reopened.' },
  essay_restored: {
    kind: 'success',
    text: 'Revision restored as a new revision. The earlier text is still in the history.',
  },

  artifact_created: { kind: 'success', text: 'Artifact created.' },
  artifact_updated: { kind: 'success', text: 'Artifact saved.' },
  artifact_deleted: { kind: 'success', text: 'Artifact deleted.' },
  file_uploaded: { kind: 'success', text: 'File uploaded. Derivatives are being generated.' },

  import_saved: { kind: 'success', text: 'Your choices are saved. Nothing is created yet.' },
  import_created: { kind: 'success', text: 'The pieces are created, all of them private.' },
  import_discarded: { kind: 'success', text: 'The import is gone.' },
  source_text_added: { kind: 'success', text: 'The text is on its source. Only you can read it.' },
  source_text_deleted: { kind: 'success', text: 'The text is deleted. The source is still here.' },
  source_page_added: { kind: 'success', text: 'Page added. Paste the next one below.' },
  source_page_saved: { kind: 'success', text: 'Page saved.' },
  source_page_deleted: { kind: 'success', text: 'Page deleted.' },
  source_page_gone: {
    kind: 'error',
    text: 'That page has been deleted since you opened it, so nothing was changed.',
  },
  source_page_empty: { kind: 'error', text: 'That page had no text, so nothing was changed.' },

  manuscript_created: { kind: 'success', text: 'Manuscript created.' },
  manuscript_updated: { kind: 'success', text: 'Manuscript saved.' },
  manuscript_deleted: { kind: 'success', text: 'Manuscript deleted.' },
  section_added: { kind: 'success', text: 'Added to the outline.' },
  section_removed: { kind: 'success', text: 'Removed from the outline.' },
  section_updated: { kind: 'success', text: 'Outline updated.' },
  section_moved: { kind: 'success', text: 'Moved, with its sections.' },
  section_not_moved: {
    kind: 'success',
    text: 'Nothing moved. It is there already, or can go no further that way.',
  },
  section_too_deep: { kind: 'error', text: 'Its sections would be nested too deep there.' },
  versions_named: { kind: 'success', text: 'The saved version of every piece has that name now.' },
  version_named: { kind: 'success', text: 'Version named.' },
  version_name_removed: { kind: 'success', text: 'Name removed. The version is still here.' },
  version_name_missing: { kind: 'error', text: 'Type a name first.' },
  section_duplicate: { kind: 'error', text: 'That item is already in this manuscript.' },
  section_unknown: { kind: 'error', text: 'No such item to add.' },
  parts_saved: { kind: 'success', text: 'Saved. Every export starts from this choice.' },
  appendix_started: {
    kind: 'success',
    text: 'The appendix is at the end of the outline, private and ready to edit.',
  },
  appendix_no_records: {
    kind: 'error',
    text: 'There are no records of that kind to start from yet.',
  },
  build_editing_private: {
    kind: 'error',
    text: 'An editing copy prints your private marks, so it can only be made for you. Choose “Administrator”.',
  },
  build_unknown_chapter: {
    kind: 'error',
    text: 'That chapter is not in the outline the chosen audience can see.',
  },
  build_one_chapter: {
    kind: 'error',
    text: 'That file holds one chapter. Compile the whole document to offer it for download.',
  },
  committee_copy_queued: {
    kind: 'success',
    text: 'The committee copy is being made. It appears in the list under Compile.',
  },
  committee_source_needed: {
    kind: 'error',
    text: 'Not made: some places still say a source is needed. They are listed first below.',
  },
  university_saved: { kind: 'success', text: 'Saved. New committee copies follow these settings.' },
  word_template_saved: { kind: 'success', text: 'Your Word files follow this template now.' },
  word_template_removed: { kind: 'success', text: 'The template is no longer used.' },
  build_queued: {
    kind: 'success',
    text: 'Compilation queued. Refresh in a moment for the result.',
  },
  build_published: {
    kind: 'success',
    text:
      'This build is now the manuscript’s public download. ' +
      'Every section in it is re-checked on each request, so unpublishing one stops the download.',
  },
  build_withdrawn: {
    kind: 'success',
    text: 'Download withdrawn. The link stops working on the next request.',
  },
  build_not_succeeded: {
    kind: 'error',
    text: 'That build has not finished compiling, so there is nothing to publish.',
  },
  build_no_output: {
    kind: 'error',
    text: 'That build produced no file. Compile it again.',
  },
  build_not_public_audience: {
    kind: 'error',
    text:
      'That build was assembled for an administrator, so it contains private sections ' +
      'and can never be published. Compile a public build instead.',
  },
  build_manuscript_not_public: {
    kind: 'error',
    text: 'Publish the manuscript itself before offering a download of it.',
  },
  build_no_recorded_items: {
    kind: 'error',
    text:
      'This build predates the record of what went into it, so its contents cannot be ' +
      're-checked. Compile it again and publish the new build.',
  },
  build_source_needed: {
    kind: 'error',
    text:
      'This build prints “[source needed]”, so it is not ready to publish. Give those places ' +
      'their sources, compile it again, and publish the new build.',
  },
  build_contains_unpublished: {
    kind: 'error',
    text:
      'Something this build was compiled from is no longer published, so the file would ' +
      'disclose it. Compile it again, or publish what it names first.',
  },

  geocode_queued: {
    kind: 'success',
    text:
      'Lookup queued. Coordinates you entered by hand are never overwritten, ' +
      'so clear them first if you want the result to win.',
  },
  geocode_already_queued: { kind: 'success', text: 'A lookup for this place is already queued.' },

  party_alias_saved: {
    kind: 'success',
    text: 'Saved. Documents with that spelling are grouped under the organization.',
  },
  party_alias_removed: {
    kind: 'success',
    text: 'Removed. That spelling is shown as printed again.',
  },
  party_alias_invalid: { kind: 'error', text: 'Choose an organization for that spelling.' },
});

export function flashFor(request: FastifyRequest): Flash | null {
  const code = (request.query as { msg?: unknown } | undefined)?.msg;
  if (typeof code !== 'string') return null;
  return FLASH_MESSAGES[code] ?? null;
}

/**
 * Constrains a redirect target to a path within this site.
 *
 * A `returnTo` taken from a form is attacker-controllable; anything that is
 * not a bare admin path becomes the dashboard rather than an open redirect.
 */
export function safeReturn(value: string): string {
  return /^\/admin\/[A-Za-z0-9/_-]{0,190}$/.test(value) ? value : '/admin';
}

/** The first bytes of every zip archive, which a .docx is. */
export function isZip(contents: Buffer): boolean {
  return contents.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
}

/**
 * An uploaded file's bytes, or null when it is larger than `limit`.
 *
 * Past the limit it reads on but keeps nothing, so the browser finishes
 * sending and gets to see the answer.
 */
export async function readUpload(
  upload: NonNullable<FastifyRequest['upload']>,
  limit: number,
): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of upload.file) {
    size += (chunk as Buffer).length;
    if (size <= limit) parts.push(chunk as Buffer);
  }
  return size > limit || upload.file.truncated ? null : Buffer.concat(parts);
}

/** The signed-in administrator's id, for audit entries. */
export function actorId(request: FastifyRequest): string {
  return request.viewer.kind === 'admin' ? String(request.viewer.userId) : 'unknown';
}
