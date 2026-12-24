// The Memory screen (plan section 7.1): the engine's memory index (engine/src/ael/memory.py) and
// the folders it keeps indexed (engine/src/ael/ingest.py), as the renderer sees them. Watched
// folders live in the policy's [[memory.watch]] tables: adding or removing one changes the policy,
// so it needs a click or key press in the app just before (the presence token).
import { z } from 'zod';

/** A collection's name, as the engine checks it (ael.memory.COLLECTION_NAME). */
export const CollectionNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const ItemIdSchema = z.string().min(1).max(256);
export const MAX_MEMORY_TEXT = 100_000;
export const MAX_MEMORY_QUERY = 2_000;
export const MEMORY_PAGE = 50;

export const MemoryCollectionSchema = z
  .object({
    name: z.string(),
    model: z.string(),
    dimensions: z.number().int(),
    count: z.number().int(),
    createdMs: z.number(),
    updatedMs: z.number(),
    /** The agent whose memory this is (`agent.<name>`), or null for a collection of documents. */
    agent: z.string().nullable(),
  })
  .strict();
export type MemoryCollection = z.infer<typeof MemoryCollectionSchema>;

export const WatchKeySchema = z.string().regex(/^[0-9a-f]{16}$/);

export const MemoryWatchSchema = z
  .object({
    key: WatchKeySchema,
    folder: z.string(),
    collection: z.string(),
    pattern: z.string(),
    recursive: z.boolean(),
    state: z.enum(['watching', 'error', 'starting']),
    error: z.string().nullable(),
    files: z.object({ indexed: z.number().int(), failed: z.number().int(), skipped: z.number().int() }).strict(),
    pending: z.number().int(),
    lastScanMs: z.number().nullable(),
    problems: z.array(z.object({ file: z.string(), error: z.string().nullable() }).strict()),
  })
  .strict();
export type MemoryWatch = z.infer<typeof MemoryWatchSchema>;

export const MemoryViewSchema = z
  .object({
    available: z.boolean(),
    backend: z.enum(['sqlite', 'postgres']).nullable(),
    /** Why the index is not open, when it is not. */
    error: z.string().nullable(),
    collections: z.array(MemoryCollectionSchema),
    watches: z.array(MemoryWatchSchema),
    /** Set when the policy cannot be read, so watches may be out of date. */
    watchError: z.string().nullable(),
  })
  .strict();
export type MemoryView = z.infer<typeof MemoryViewSchema>;

const MetadataSchema = z.record(z.string(), z.unknown()).nullable();

export const MemoryItemSchema = z
  .object({
    id: z.string(),
    text: z.string(),
    source: z.string().nullable(),
    metadata: MetadataSchema,
    createdMs: z.number(),
    updatedMs: z.number(),
  })
  .strict();
export type MemoryItem = z.infer<typeof MemoryItemSchema>;

export const MemoryItemsSchema = z
  .object({
    collection: MemoryCollectionSchema,
    items: z.array(MemoryItemSchema),
    offset: z.number().int(),
    sources: z.array(z.string()),
  })
  .strict();
export type MemoryItems = z.infer<typeof MemoryItemsSchema>;

export const MemoryHitSchema = z
  .object({ id: z.string(), text: z.string(), source: z.string().nullable(), metadata: MetadataSchema, score: z.number() })
  .strict();
export type MemoryHit = z.infer<typeof MemoryHitSchema>;

export const MemoryItemsRequestSchema = z
  .object({
    collection: CollectionNameSchema,
    offset: z.number().int().min(0).max(10_000_000),
    source: z.string().min(1).max(4096).optional(),
  })
  .strict();
export type MemoryItemsRequest = z.infer<typeof MemoryItemsRequestSchema>;

export const MemorySearchSchema = z
  .object({ collection: CollectionNameSchema, query: z.string().trim().min(1).max(MAX_MEMORY_QUERY) })
  .strict();
export type MemorySearch = z.infer<typeof MemorySearchSchema>;

export const MemoryEditSchema = z
  .object({ collection: CollectionNameSchema, id: ItemIdSchema, text: z.string().min(1).max(MAX_MEMORY_TEXT) })
  .strict();
export type MemoryEdit = z.infer<typeof MemoryEditSchema>;

export const MemoryDeleteSchema = z.union([
  z.object({ collection: CollectionNameSchema, ids: z.array(ItemIdSchema).min(1).max(500) }).strict(),
  z.object({ collection: CollectionNameSchema, source: z.string().min(1).max(4096) }).strict(),
]);
export type MemoryDelete = z.infer<typeof MemoryDeleteSchema>;

export const MemoryExportedSchema = z.object({ path: z.string(), count: z.number().int() }).strict();
export type MemoryExported = z.infer<typeof MemoryExportedSchema>;
