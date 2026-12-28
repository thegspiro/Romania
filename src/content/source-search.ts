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
const NAME_PARTS = [
  'family',
  'given',
  'literal',
  'non-dropping-particle',
  'dropping-particle',
] as const;

const NAME_PATHS = CONTRIBUTORS.flatMap((role) =>
  NAME_PARTS.map((part) => `$."${role}"[*]."${part}"`),
);

/** The year alone: "12" should not find everything dated in December. */
const DATE_PATHS = ['issued', 'original-date'].flatMap((field) => [
  `$."${field}"."date-parts"[*][0]`,
  `$."${field}".literal`,
]);

const IDENTIFIER_PATHS = ['$.DOI', '$.ISBN'];

/**
 * SQL expressions to search, for a `source_detail` joined as `alias`.
 *
 * JSON text compares by its bytes, so each is given the collation the text
 * columns have; without it "tismaneanu" would not find "Tismăneanu".
 */
export function sourceCitationColumns(alias: string): string[] {
  if (!/^[a-z]{1,8}$/.test(alias)) throw new TypeError(`Invalid table alias: ${alias}`);
  return [NAME_PATHS, DATE_PATHS, IDENTIFIER_PATHS].map(
    (paths) =>
      `CAST(JSON_EXTRACT(${alias}.csl_json, ${paths.map((path) => `'${path}'`).join(', ')}) ` +
      `AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_0900_ai_ci`,
  );
}
