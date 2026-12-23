// Small file helpers for setup: atomic owner-only writes and the ownership marker that lets
// Reset delete only what AEL created.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Writes a file atomically (temp file, then rename), owner-only on POSIX. */
export function writePrivate(file: string, text: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** The file that marks a folder as created by AEL (docs/desktop-app.md, "Reset"). */
export const OWNED_MARKER = '.ael-owned';

/**
 * Creates `dir` if it does not exist and marks it as AEL's. A folder that already existed is
 * left unmarked, so Reset will not delete it: in development the data root's `models/` is the
 * dev Ollama's store, which AEL did not create.
 */
export function ensureOwnedDir(dir: string): boolean {
  if (fs.existsSync(dir)) return isOwned(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, OWNED_MARKER), 'Created by AEL. Settings > Reset deletes this folder.\n', { mode: 0o600 });
  return true;
}

export function isOwned(dir: string): boolean {
  return fs.existsSync(path.join(dir, OWNED_MARKER));
}

/** Bytes used by a folder tree (symlinks not followed). */
export function treeSize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += treeSize(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // gone meanwhile
      }
    }
  }
  return total;
}
