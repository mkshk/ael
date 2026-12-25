// AEL's list of MCP servers (catalog/mcp.json; docs/catalog.md; decision 0014, item 6). Bundled into
// the app, so the list never comes from the network at run time: which servers, at which address or
// package version, and the integrity of every package a local server installs, ship with each release.
import { z } from 'zod';
import mcpJson from '../../../../catalog/mcp.json';
import { ServerNameSchema } from '../../shared/integrations';

const LockEntrySchema = z
  .object({
    path: z.string().regex(/^node_modules\//),
    version: z.string(),
    resolved: z.string().startsWith('https://registry.npmjs.org/'),
    integrity: z.string().startsWith('sha512-'),
  })
  .strict();

const Common = {
  id: ServerNameSchema,
  name: z.string().min(1),
  publisher: z.string().min(1),
  description: z.string().min(1),
};

const RemoteEntry = z
  .object({
    ...Common,
    kind: z.literal('remote'),
    url: z.string().url().startsWith('https://'),
    auth: z.enum(['none', 'key', 'oauth']),
    key_help: z.string().optional(),
    docs: z.string().url(),
  })
  .strict();

const LocalEntry = z
  .object({
    ...Common,
    kind: z.literal('local'),
    package: z.string().regex(/^(@[a-z0-9-]+\/)?[a-z0-9._-]+$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    bin: z.string().regex(/^[A-Za-z0-9_./-]+$/).refine((b) => !b.split('/').includes('..')),
    /** {folder}: the folder the person chooses; {dir}: the server's own folder in AEL's data. */
    args: z.array(z.string()),
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).optional(),
    licence: z.string().min(1),
    source: z.string().url(),
    size_bytes: z.number().int().positive(),
    lock: z.array(LockEntrySchema).min(1),
  })
  .strict();

export const McpCatalogSchema = z
  .object({
    schema: z.literal('ael-mcp-catalog/1'),
    version: z.string(),
    note: z.string(),
    servers: z.array(z.discriminatedUnion('kind', [RemoteEntry, LocalEntry])),
  })
  .strict()
  .superRefine((catalog, ctx) => {
    const ids = catalog.servers.map((s) => s.id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'server ids must be unique' });
    for (const s of catalog.servers) {
      if (s.kind === 'local' && !s.lock.some((l) => l.path === `node_modules/${s.package}` && l.version === s.version)) {
        ctx.addIssue({ code: 'custom', message: `${s.id}: lock does not hold ${s.package}@${s.version}` });
      }
    }
  });

export type McpCatalog = z.infer<typeof McpCatalogSchema>;
export type McpCatalogEntry = McpCatalog['servers'][number];
export type LocalCatalogEntry = Extract<McpCatalogEntry, { kind: 'local' }>;

export const MCP_CATALOG: McpCatalog = McpCatalogSchema.parse(mcpJson);

export function catalogEntry(id: string): McpCatalogEntry | undefined {
  return MCP_CATALOG.servers.find((s) => s.id === id);
}
