/**
 * The parts of a source's citation a search looks through.
 *
 * Authors, dates and identifiers live only in `source_detail.csl_json`, so a
 * search over the columns beside it finds a book by its title but not by who
 * wrote it. The source list, the search across everything and the editor's
 * citation picker all read this one list, so they agree about what finds a
 * source.
 *
 * `note` is left out on purpose: it is a private field, and a visitor could
 * otherwise learn what it says by searching for it.
 */
const CONTRIBUTORS = ['author', 'editor', 'translator', 'container-author', 'recipient'] as const;

/** The year alone: "12" should not find everything dated in December. */
const DATE_PATHS = ['issued', 'original-date'].flatMap((field) => [
  `$."${field}"."date-parts"[*][0]`,
  `$."${field}".literal`,
]);

const IDENTIFIER_PATHS = ['$.DOI', '$.ISBN'];

function checkAlias(alias: string): void {
  if (!/^[a-z]{1,8}$/.test(alias)) throw new TypeError(`Invalid table alias: ${alias}`);
}

/**
 * JSON text compares by its bytes, so what is read from it is given the
 * collation the text columns have; without it "tismaneanu" would not find
 * "Tismăneanu".
 */
function collated(expression: string): string {
  return `CAST(${expression} AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_ai_ci`;
}

function extracted(alias: string, paths: readonly string[]): string {
  return `JSON_EXTRACT(${alias}.csl_json, ${paths.map((path) => `'${path}'`).join(', ')})`;
}

/**
 * Everybody named in the record, each written the ways a person types a name:
 * "Dennis Deletant", "Deletant, Dennis" and "Deletant Dennis". The parts are
 * stored apart, so a quoted name is found only once they are joined.
 *
 * An array rather than GROUP_CONCAT, which cuts its result off at a length the
 * server chooses and would lose the last authors of a long list.
 */
function contributorNames(alias: string): string {
  const people = extracted(
    alias,
    CONTRIBUTORS.map((role) => `$."${role}"[*]`),
  );
  const part = (column: string, key: string): string =>
    `${column} VARCHAR(1000) CHARACTER SET utf8mb4 PATH '$."${key}"'`;
  return `(SELECT JSON_ARRAYAGG(CONCAT_WS(' | ',
      n.whole,
      CONCAT_WS(' ', n.given, n.dropping, n.particle, n.family, n.suffix),
      CONCAT_WS(', ', CONCAT_WS(' ', n.particle, n.family), CONCAT_WS(' ', n.given, n.dropping)),
      CONCAT_WS(' ', n.particle, n.family, n.given, n.dropping)))
    FROM JSON_TABLE(${people}, '$[*]' COLUMNS (
      ${part('whole', 'literal')},
      ${part('given', 'given')},
      ${part('family', 'family')},
      ${part('dropping', 'dropping-particle')},
      ${part('particle', 'non-dropping-particle')},
      ${part('suffix', 'suffix')})) n)`;
}

/** SQL expressions to search, for a `source_detail` joined as `alias`. */
export function sourceCitationColumns(alias: string): string[] {
  checkAlias(alias);
  return [
    contributorNames(alias),
    extracted(alias, DATE_PATHS),
    extracted(alias, IDENTIFIER_PATHS),
  ].map(collated);
}

/**
 * The DOI in a term that says it is one, by its web address or by "doi:".
 *
 * Such a term names one work, so it is compared whole: as part of the text,
 * `10.1234/article.1` would also find `10.1234/article.10`. A DOI typed without
 * either may be half of one and is matched like any other word.
 */
export function doiFromTerm(term: string): string | null {
  return /^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)\s*(10\..+)$/i.exec(term)?.[1] ?? null;
}

/** The record's DOI without the web address some catalogues keep in front of it. */
export function sourceDoiColumn(alias: string): string {
  checkAlias(alias);
  const stored = collated(`JSON_UNQUOTE(${extracted(alias, ['$.DOI'])})`);
  return `REGEXP_REPLACE(${stored}, '^(https?://(dx[.])?doi[.]org/|doi:) *', '')`;
}
