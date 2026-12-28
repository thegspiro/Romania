/**
 * Addresses of the application's own scripts and styles.
 *
 * Browsers may keep these files for a week, which is right while they stay the
 * same and wrong after an upgrade: the new page would run with the old script.
 * So each address carries a short hash of the file. A changed file has a new
 * address and is fetched at once; an unchanged one stays cached.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const VERSIONED = /\.(?:js|css)$/;

/** Reads every script and style under `root` once, when the server starts. */
export function assetAddresses(root: string, prefix = '/assets/'): (path: string) => string {
  const versions = new Map<string, string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !VERSIONED.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const hash = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12);
    versions.set(relative(root, file).split(sep).join('/'), hash);
  }

  // A file that is not there keeps its plain address, so it is an ordinary 404
  // for that one file and the page around it still opens.
  return (path) => {
    const version = versions.get(path);
    return version === undefined ? `${prefix}${path}` : `${prefix}${path}?v=${version}`;
  };
}
