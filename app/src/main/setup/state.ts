// What setup has done, in SETTINGS/setup.json. Folders follow from the data root and the
// versions recorded here (docs/desktop-app.md, "Setup"):
//
//   DATA/bin/ollama/<version>/          Ollama, unpacked
//   DATA/bin/postgres/<version>/<root>/ PostgreSQL, with pgvector added
//   DATA/pg/data/                        the one cluster; each profile has a database and role
//   DATA/ollama/home/                    HOME for the managed Ollama (its identity key)
//   DATA/models/                         OLLAMA_MODELS (another folder can be chosen)
//   DATA/downloads/                      archives while they download (deleted once unpacked)
//   DATA/profiles/<name>/backups/        pg_dump files
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ModelRefSchema, PlanChoiceSchema, RoleSchema, TierIdSchema } from '../../shared/setup';
import { writePrivate } from './fs-util';

export const SetupFileSchema = z
  .object({
    schema: z.literal(1),
    status: z.enum(['new', 'skipped', 'incomplete', 'ready']),
    tier: TierIdSchema.nullable(),
    choice: PlanChoiceSchema.nullable(),
    roles: z.partialRecord(RoleSchema, ModelRefSchema),
    ollama: z
      .object({
        mode: z.enum(['managed', 'existing', 'none']),
        version: z.string().nullable(),
        /** The managed server's port, fixed at install: the policy's [models] url names it. */
        port: z.number().int().min(1024).max(65535).nullable(),
        /** For mode existing: the server the person chose. */
        url: z.string().nullable(),
      })
      .strict(),
    postgres: z
      .object({
        version: z.string().nullable(),
        /** The archive's top folder under bin/postgres/<version>/. */
        root: z.string().nullable(),
        initialized: z.boolean(),
        /** Profiles whose database and role exist. */
        databases: z.array(z.string()),
        lastBackupAt: z.string().nullable(),
      })
      .strict(),
    models: z.array(z.object({ name: ModelRefSchema, warmed: z.boolean() }).strict()),
    modelsDir: z.string().nullable(),
    /** The run store the engine is told to use. */
    store: z.enum(['sqlite', 'postgres']),
    catalogVersion: z.string().nullable(),
    updatedAt: z.string(),
  })
  .strict();
export type SetupFile = z.infer<typeof SetupFileSchema>;

export function emptySetup(): SetupFile {
  return {
    schema: 1,
    status: 'new',
    tier: null,
    choice: null,
    roles: {},
    ollama: { mode: 'none', version: null, port: null, url: null },
    postgres: { version: null, root: null, initialized: false, databases: [], lastBackupAt: null },
    models: [],
    modelsDir: null,
    store: 'sqlite',
    catalogVersion: null,
    updatedAt: new Date(0).toISOString(),
  };
}

export class SetupStateStore {
  private cached: SetupFile | null = null;

  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The state; a missing file is a fresh install, a damaged one is reported and treated as fresh. */
  read(onDamaged?: (message: string) => void): SetupFile {
    if (this.cached) return structuredClone(this.cached);
    let state: SetupFile;
    try {
      state = SetupFileSchema.parse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onDamaged?.(`setup.json could not be read; starting setup afresh (${String(error)})`);
      state = emptySetup();
    }
    this.cached = state;
    return structuredClone(state);
  }

  update(change: (state: SetupFile) => void): SetupFile {
    const state = this.read();
    change(state);
    state.updatedAt = this.now().toISOString();
    const valid = SetupFileSchema.parse(state);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivate(this.file, JSON.stringify(valid, null, 2) + '\n');
    this.cached = valid;
    return structuredClone(valid);
  }

  forget(): void {
    this.cached = null;
  }
}

/** Folders that follow from the data root. */
export function setupPaths(dataDir: string) {
  return {
    bin: path.join(dataDir, 'bin'),
    ollamaRoot: (version: string) => path.join(dataDir, 'bin', 'ollama', version),
    postgresRoot: (version: string, root: string) => path.join(dataDir, 'bin', 'postgres', version, root),
    postgresVersionDir: (version: string) => path.join(dataDir, 'bin', 'postgres', version),
    pg: path.join(dataDir, 'pg'),
    cluster: path.join(dataDir, 'pg', 'data'),
    ollamaHome: path.join(dataDir, 'ollama', 'home'),
    ollamaDir: path.join(dataDir, 'ollama'),
    defaultModels: path.join(dataDir, 'models'),
    downloads: path.join(dataDir, 'downloads'),
    profile: (name: string) => path.join(dataDir, 'profiles', name),
    backups: (name: string) => path.join(dataDir, 'profiles', name, 'backups'),
    cudaCache: path.join(dataDir, 'ollama', 'cuda-cache'),
  };
}
export type SetupPaths = ReturnType<typeof setupPaths>;
