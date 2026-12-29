// The Documents screen (decision 0025): AEL's own documents, kept in the profile by the engine
// (engine/src/ael/documents) and edited live by the person and by tasks. The renderer names a
// document by id only. Files exist only on import and export, through the system's dialogs, which
// the main process shows. Deleting a document and undoing a task's edits need a click or a key
// press in the app just before (the presence token).
//
// "Docs" here, to keep these apart from the workflow editor's documents (./editor.ts).
import { z } from 'zod';

/** A document's id, as the engine makes it (ael.documents.store.DOC_ID). */
export const DocIdSchema = z.string().regex(/^d[0-9a-z]{10}$/);
/** A block's id (ael.documents.model.BLOCK_ID). */
export const BlockIdSchema = z.string().regex(/^b[0-9a-z]{6}$/);
export const RunRefSchema = z.string().regex(/^[0-9a-f]{12}$/);

export const MAX_DOC_TITLE = 200;
/** One edit from the editor, base64 (the engine takes up to 16 MiB of update). */
export const MAX_DOC_UPDATE = Math.ceil((16 * 1024 * 1024 * 4) / 3) + 4;

export const DocInfoSchema = z
  .object({
    id: DocIdSchema,
    title: z.string(),
    /** ISO 8601, UTC. */
    created: z.string(),
    updated: z.string(),
    /** "you", or the task (run) that created it. */
    createdBy: z.enum(['you', 'task']),
    run: z.string().nullable(),
    /** Bytes of the document's Yjs state. */
    size: z.number().int(),
  })
  .strict();
export type DocInfo = z.infer<typeof DocInfoSchema>;

export const DocTitleSchema = z.string().trim().min(1).max(MAX_DOC_TITLE);

/** `run`: only the documents that run created or changed (the Tasks screen's run card). */
export const DocListRequestSchema = z.object({ query: z.string().max(100).optional(), run: RunRefSchema.optional() }).strict();
export type DocListRequest = z.infer<typeof DocListRequestSchema>;

export const DocCreateSchema = z.object({ title: DocTitleSchema }).strict();
export type DocCreate = z.infer<typeof DocCreateSchema>;

export const DocRenameSchema = z.object({ id: DocIdSchema, title: DocTitleSchema }).strict();
export type DocRename = z.infer<typeof DocRenameSchema>;

export const DOC_FORMATS = ['docx', 'pdf', 'md', 'html'] as const;
export const DocFormatSchema = z.enum(DOC_FORMATS);
export type DocFormat = z.infer<typeof DocFormatSchema>;

export const DocExportSchema = z.object({ id: DocIdSchema, format: DocFormatSchema }).strict();
export type DocExport = z.infer<typeof DocExportSchema>;
export const DocExportedSchema = z.object({ path: z.string(), format: DocFormatSchema }).strict();
export type DocExported = z.infer<typeof DocExportedSchema>;

/** A task that changed the document (GET /v1/documents/{id}/history), newest first. */
export const DocRunSchema = z
  .object({ run: z.string(), blocks: z.number().int(), added: z.number().int(), first: z.string(), last: z.string() })
  .strict();
export type DocRun = z.infer<typeof DocRunSchema>;

export const DocUndoSchema = z.object({ id: DocIdSchema, run: RunRefSchema }).strict();
export type DocUndo = z.infer<typeof DocUndoSchema>;
export const DocUndoneSchema = z.object({ removed: z.number().int(), restored: z.number().int(), reinserted: z.number().int() }).strict();
export type DocUndone = z.infer<typeof DocUndoneSchema>;

/** The person's edit: a Yjs update, base64. */
export const DocUpdateSchema = z
  .object({ id: DocIdSchema, update: z.string().min(1).max(MAX_DOC_UPDATE).regex(/^[A-Za-z0-9+/]+={0,2}$/) })
  .strict();
export type DocUpdate = z.infer<typeof DocUpdateSchema>;

export const DocWatchIdSchema = z.string().regex(/^dw[0-9]{1,9}$/);

/** Where a task is writing: the editor marks that block. */
export const DocPresenceSchema = z.object({ run: z.string(), block: z.string(), label: z.string() }).strict();
export type DocPresence = z.infer<typeof DocPresenceSchema>;

/** What the main process sends an open editor (Events.docsLive), from GET /v1/documents/{id}/live. */
export const DocLiveMessageSchema = z.discriminatedUnion('kind', [
  /** The whole document (on opening, and again after a reconnect: Yjs merges it). */
  z.object({ kind: z.literal('state'), watchId: DocWatchIdSchema, state: z.string(), presence: z.array(DocPresenceSchema), document: DocInfoSchema }).strict(),
  /** An edit: by the person (this window's own, or another) or by a task. */
  z.object({ kind: z.literal('update'), watchId: DocWatchIdSchema, update: z.string(), by: z.enum(['you', 'task']), run: z.string().nullable() }).strict(),
  z.object({ kind: z.literal('presence'), watchId: DocWatchIdSchema, presence: z.array(DocPresenceSchema) }).strict(),
  z.object({ kind: z.literal('meta'), watchId: DocWatchIdSchema, document: DocInfoSchema }).strict(),
  z.object({ kind: z.literal('deleted'), watchId: DocWatchIdSchema }).strict(),
  z.object({ kind: z.literal('reconnecting'), watchId: DocWatchIdSchema }).strict(),
  /** The stream stopped for good: `code` says why (not_found, ...). */
  z.object({ kind: z.literal('end'), watchId: DocWatchIdSchema, code: z.string() }).strict(),
]);
export type DocLiveMessage = z.infer<typeof DocLiveMessageSchema>;
