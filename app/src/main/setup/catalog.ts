// The catalogs the setup wizard installs from (catalog/models.json, catalog/runtimes.json;
// docs/catalog.md). They are bundled into the app, so setup never fetches a list from the
// network: what can be installed, from where, and with which SHA-256, ships with each release.
import { z } from 'zod';
import modelsJson from '../../../../catalog/models.json';
import runtimesJson from '../../../../catalog/runtimes.json';
import { ModelRefSchema, RoleSchema, TierIdSchema, type PlanChoice, type Role, type TierId } from '../../shared/setup';

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const CatalogModelEntry = z
  .object({
    family: z.string(),
    licence: z.string(),
    licence_note: z.string().optional(),
    page: z.string().url(),
    uses: z.array(z.string()),
    size_bytes: z.number().int().positive(),
    manifest: digest,
    weights: digest,
  })
  .strict();

const PlanEntry = z
  .object({
    roles: z.partialRecord(RoleSchema, ModelRefSchema).refine((r) => !!r.default && !!r.embed, 'default and embed are required'),
    postgres: z.boolean(),
  })
  .strict();

export const ModelCatalogSchema = z
  .object({
    schema: z.literal('ael-model-catalog/1'),
    version: z.string(),
    note: z.string(),
    models: z.record(ModelRefSchema, CatalogModelEntry),
    tiers: z.record(
      TierIdSchema,
      z.object({ chat_options: z.record(z.string(), z.unknown()), recommended: PlanEntry, minimal: PlanEntry }).strict(),
    ),
  })
  .strict()
  .superRefine((catalog, ctx) => {
    for (const [tier, plans] of Object.entries(catalog.tiers)) {
      for (const [name, plan] of Object.entries({ recommended: plans.recommended, minimal: plans.minimal })) {
        for (const [role, ref] of Object.entries(plan.roles)) {
          if (!catalog.models[ref]) ctx.addIssue({ code: 'custom', message: `${tier} ${name} ${role}: ${ref} is not in models` });
        }
      }
    }
  });
export type ModelCatalog = z.infer<typeof ModelCatalogSchema>;

export const TARGETS = ['linux-x64', 'win-x64', 'mac-x64', 'mac-arm64'] as const;
export type Target = (typeof TARGETS)[number];

const Download = z
  .object({
    asset: z.string(),
    format: z.enum(['tar.gz', 'tar.zst', 'zip']),
    url: z.string().url().startsWith('https://github.com/'),
    size_bytes: z.number().int().positive(),
    sha256,
  })
  .strict();

/** A folder inside an archive or an install: relative, no "..". */
const relativePath = z
  .string()
  .regex(/^(\.|[A-Za-z0-9_+-][A-Za-z0-9._+-]*(\/[A-Za-z0-9_+-][A-Za-z0-9._+-]*)*)$/)
  .refine((p) => !p.split('/').includes('..'), 'no ".." in paths');

/** A Workspace runtime archive: its top folder, the folders that go on PATH, and its main binary. */
const RuntimeDownload = Download.extend({ root: relativePath, path: z.array(relativePath).min(1).max(4), binary: relativePath }).strict();
const NodeDownload = RuntimeDownload.extend({ url: z.string().url().startsWith('https://nodejs.org/dist/') }).strict();
const GithubRuntime = z
  .object({
    version: z.string(),
    licence: z.string(),
    page: z.string().url(),
    repo: z.string(),
    tag: z.string(),
    targets: z.record(z.enum(TARGETS), RuntimeDownload),
  })
  .strict();

export const RuntimeCatalogSchema = z
  .object({
    schema: z.literal('ael-runtime-catalog/1'),
    version: z.string(),
    note: z.string(),
    ollama: z
      .object({
        version: z.string(),
        licence: z.string(),
        page: z.string().url(),
        repo: z.string(),
        tag: z.string(),
        checksums: z.string(),
        targets: z.record(z.enum(TARGETS), Download.extend({ binary: z.string() }).strict()),
      })
      .strict(),
    postgres: z
      .object({
        version: z.string(),
        major: z.number().int(),
        licence: z.string(),
        page: z.string().url(),
        repo: z.string(),
        tag: z.string(),
        targets: z.record(z.enum(TARGETS), Download.extend({ root: z.string() }).strict()),
      })
      .strict(),
    pgvector: z
      .object({
        version: z.string(),
        licence: z.string(),
        page: z.string().url(),
        repo: z.string(),
        tag: z.string(),
        commit: z.string().regex(/^[0-9a-f]{40}$/),
        note: z.string(),
      })
      .strict(),
    workspace: z
      .object({
        note: z.string(),
        node: z
          .object({
            version: z.string(),
            licence: z.string(),
            page: z.string().url(),
            checksums: z.string().url().startsWith('https://nodejs.org/dist/'),
            targets: z.record(z.enum(TARGETS), NodeDownload),
          })
          .strict(),
        uv: GithubRuntime,
        python: GithubRuntime,
      })
      .strict(),
  })
  .strict();
export type RuntimeCatalog = z.infer<typeof RuntimeCatalogSchema>;
export type RuntimeDownloadSpec = z.infer<typeof RuntimeDownload>;
export type DownloadSpec = z.infer<typeof Download>;

export const modelCatalog: ModelCatalog = ModelCatalogSchema.parse(modelsJson);
export const runtimeCatalog: RuntimeCatalog = RuntimeCatalogSchema.parse(runtimesJson);

/** The catalog target for this OS and CPU, or null where AEL provisions nothing (yet). */
export function targetOf(platform: NodeJS.Platform, arch: string): Target | null {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'win32' && arch === 'x64') return 'win-x64';
  if (platform === 'darwin' && arch === 'x64') return 'mac-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'mac-arm64';
  return null;
}

/** Disk a model takes: what it downloads (Ollama stores the blobs as they come). */
export function modelSize(ref: string, catalog: ModelCatalog = modelCatalog): number {
  return catalog.models[ref]?.size_bytes ?? 0;
}

/** Roles for a plan choice. Custom roles must use catalog models and keep default and embed. */
export function rolesFor(
  tier: TierId,
  choice: PlanChoice,
  custom: Partial<Record<Role, string | null>> | undefined,
  catalog: ModelCatalog = modelCatalog,
): Partial<Record<Role, string>> {
  const plans = catalog.tiers[tier];
  if (!plans) throw new Error(`no plans for tier ${tier}`);
  if (choice !== 'custom') return { ...plans[choice].roles };
  const roles: Partial<Record<Role, string>> = {};
  for (const role of RoleSchema.options) {
    const ref = custom?.[role] ?? null;
    if (ref === null) continue;
    if (!catalog.models[ref]) throw new Error(`${ref} is not in the model catalog`);
    roles[role] = ref;
  }
  if (!roles.default || !roles.embed) throw new Error('a plan needs a default model and an embedding model');
  if (!catalog.models[roles.embed]?.uses.includes('embed')) throw new Error(`${roles.embed} does not make embeddings, so it cannot be the embed model`);
  return roles;
}

/** The distinct models a set of roles needs, in role order. */
export function modelsOf(roles: Partial<Record<Role, string>>): string[] {
  const out: string[] = [];
  for (const role of RoleSchema.options) {
    const ref = roles[role];
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out;
}

/** Roles whose model chats (everything but embeddings) get the tier's context size. */
export function chatOptions(tier: TierId, catalog: ModelCatalog = modelCatalog): Record<string, unknown> {
  return catalog.tiers[tier]?.chat_options ?? {};
}

/**
 * Unpacked size over archive size, measured on the pinned archives and rounded up: Ollama
 * 1.76 GB to 2.6 GB (tar.zst, Linux), 1.81 GB to 2.44 GB (zip, Windows), 195 MB to about
 * 550 MB (tar.gz, macOS); PostgreSQL 40 MB to 116 MB (tar.gz, Linux).
 */
export const UNPACK_FACTOR = { 'tar.zst': 1.5, 'tar.gz': 3, zip: 1.4 } as const;

export function unpackedSize(spec: DownloadSpec): number {
  return Math.ceil(spec.size_bytes * UNPACK_FACTOR[spec.format]);
}
