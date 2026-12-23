// Where this build's pgvector is (docs/decisions/0006). CI builds pgvector for each target
// against the pinned PostgreSQL archive (scripts/pgvector/build.py) and the package script puts
// it in the app's resources. PGVECTOR.json says what it was built for; a build for another
// target, PostgreSQL major or pgvector version is not used.
//
// Development: AEL_PGVECTOR_DIR, else app/build/pgvector in the checkout.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const ManifestSchema = z
  .object({
    target: z.string(),
    pgvector: z.string(),
    postgres: z.string(),
    postgres_major: z.number().int(),
    commit: z.string(),
  })
  .passthrough();

export interface PgvectorLookup {
  packaged: boolean;
  resourcesPath: string;
  appPath: string;
  env: Record<string, string | undefined>;
  target: string | null;
  pgvectorVersion: string;
  postgresMajor: number;
}

export function resolvePgvectorDir(o: PgvectorLookup): string | null {
  if (!o.target) return null;
  const candidates = o.packaged
    ? [path.join(o.resourcesPath, 'pgvector')]
    : [o.env.AEL_PGVECTOR_DIR?.trim(), path.join(o.appPath, 'build', 'pgvector')].filter((d): d is string => !!d);
  for (const dir of candidates) {
    try {
      const manifest = ManifestSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, 'PGVECTOR.json'), 'utf8')));
      if (manifest.target === o.target && manifest.pgvector === o.pgvectorVersion && manifest.postgres_major === o.postgresMajor) {
        return dir;
      }
    } catch {
      // missing or unreadable: try the next
    }
  }
  return null;
}
