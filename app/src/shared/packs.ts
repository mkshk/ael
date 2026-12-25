// Packs (engine/docs/PACKS.md; docs/decisions/0015): what the Packs screen shows and sends.
//
// - Import shows what a pack asks for. The person grants it, and the app writes [packs.<id>] in the
//   policy (PUT /v1/policy with the presence token). A pack never grants itself anything.
// - The renderer names a pack file only through an inspection the main process made (a dialog, or a
//   built-in pack), and a chosen folder or file only through the main process's dialog.
// - Signatures are checked in the main process (main/packs/minisign.ts), against the keys the person
//   trusts.
import { z } from 'zod';
import { EffectSchema, RunIdSchema } from './views';

/** The engine's pack ids (engine/src/ael/packs.py, ID). */
export const PACK_ID = /^[a-z][a-z0-9_]{0,63}$/;
export const PackIdSchema = z.string().regex(PACK_ID);
export const InspectionIdSchema = z.string().regex(/^i[0-9a-f]{16}$/);
export const KeyIdSchema = z.string().regex(/^[0-9A-F]{16}$/);
/** The engine's table names (engine/src/ael/tables.py). */
export const TableNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const RowKeySchema = z.string().min(1).max(500);

const JsonValue: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValue), z.record(z.string(), JsonValue)]),
);

/**
 * - trusted: signed by a key the person trusts (`publisher` is the name they gave it);
 * - unknown: signed by a key the person has not added, so the signature cannot be checked yet;
 * - unsigned: no signature;
 * - builtin: shipped inside the app, which is itself signed;
 * - invalid: the signature does not verify, or cannot be read: the pack cannot be installed.
 */
export const SignatureStateSchema = z.enum(['trusted', 'unknown', 'unsigned', 'builtin', 'invalid']);
export type SignatureState = z.infer<typeof SignatureStateSchema>;

export const SignatureSchema = z
  .object({
    state: SignatureStateSchema,
    keyId: KeyIdSchema.nullable(),
    publisher: z.string().nullable(),
    trustedComment: z.string().nullable(),
    /** Why it is invalid or unknown, in words. */
    message: z.string().nullable(),
  })
  .strict();
export type Signature = z.infer<typeof SignatureSchema>;

/**
 * How the grant form asks for a request:
 * - fixed: the pack names the values (`values`);
 * - folder, file: the person picks one with the system dialog;
 * - account: the person picks one of their accounts (`accounts`), for mail, calendar, contacts and notes;
 * - host: the person types a web address; the grant is its host;
 * - text: the person types the value.
 */
export const RequestKindSchema = z.enum(['fixed', 'folder', 'file', 'account', 'host', 'text']);
export type RequestKind = z.infer<typeof RequestKindSchema>;

export const PermissionRequestSchema = z
  .object({
    scope: z.string(),
    kind: RequestKindSchema,
    values: z.array(z.string()).nullable(),
    /** For account, host and text: the pack's label, such as "Mail account". */
    ask: z.string().nullable(),
    why: z.string().nullable(),
    optional: z.boolean(),
    neededBy: z.array(z.string()),
    /** For account: the accounts that have the service. */
    accounts: z.array(z.string()),
  })
  .strict();
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const PackInputSchema = z
  .object({ name: z.string(), type: z.string(), required: z.boolean(), prompt: z.string().nullable() })
  .strict();
export type PackInput = z.infer<typeof PackInputSchema>;

export const PackWorkflowSchema = z
  .object({
    file: z.string(),
    workflow: z.string(),
    title: z.string(),
    summary: z.string().nullable(),
    inputs: z.array(PackInputSchema),
    effect: EffectSchema.nullable(),
    scopes: z.array(z.string()),
    /** The engine's plan, as text. */
    plan: z.string().nullable(),
    ok: z.boolean(),
  })
  .strict();
export type PackWorkflow = z.infer<typeof PackWorkflowSchema>;

export const SetupHintSchema = z
  .object({ kind: z.string(), name: z.string().nullable(), why: z.string().nullable() })
  .strict();

export const SuggestedAutomationSchema = z
  .object({
    title: z.string(),
    workflow: z.string(),
    kind: z.enum(['schedule', 'folder', 'webhook', 'mail']),
    schedule: z.string().nullable(),
    input: z.string().nullable(),
    pattern: z.string().nullable(),
    /** The workflow file in the installed pack, for the Automations form; null until installed. */
    file: z.string().nullable(),
  })
  .strict();
export type SuggestedAutomation = z.infer<typeof SuggestedAutomationSchema>;

export const GrantViewSchema = z
  .object({ version: z.string(), sha256: z.string(), permissions: z.record(z.string(), z.array(z.string())) })
  .strict();
export type GrantView = z.infer<typeof GrantViewSchema>;

/** What import (or "Grant again") shows before anything is installed or granted. */
export const PackInspectionSchema = z
  .object({
    inspection: InspectionIdSchema,
    /** Where it came from: a file or folder the person chose, the app's built-in packs, or the installed pack. */
    source: z.enum(['file', 'builtin', 'installed']),
    id: z.string(),
    name: z.string(),
    version: z.string(),
    summary: z.string(),
    publisher: z.string(),
    licence: z.string().nullable(),
    homepage: z.string().nullable(),
    sha256: z.string(),
    readme: z.string(),
    workflows: z.array(PackWorkflowSchema),
    permissions: z.array(PermissionRequestSchema),
    setup: z.array(SetupHintSchema),
    automations: z.array(SuggestedAutomationSchema),
    tests: z.array(z.string()),
    files: z.number().int(),
    bytes: z.number().int(),
    problems: z.array(z.string()),
    warnings: z.array(z.string()),
    signature: SignatureSchema,
    /** The installed pack of this id: its version, and whether this one is the same pack. */
    installed: z.object({ version: z.string(), same: z.boolean() }).strict().nullable(),
    grant: GrantViewSchema.nullable(),
    /** Whether it can be installed and granted: no problems and no signature that fails. */
    installable: z.boolean(),
  })
  .strict();
export type PackInspection = z.infer<typeof PackInspectionSchema>;

export const PackSummarySchema = z
  .object({
    id: PackIdSchema,
    name: z.string(),
    version: z.string(),
    summary: z.string(),
    publisher: z.string(),
    sha256: z.string(),
    signed: z.boolean(),
    ok: z.boolean(),
    problems: z.array(z.string()),
    workflows: z.array(z.object({ workflow: z.string(), title: z.string(), summary: z.string().nullable(), file: z.string() }).strict()),
    automations: z.array(SuggestedAutomationSchema),
    granted: z.boolean(),
    /** The installed pack is not the one granted: real runs wait until it is granted again. */
    changed: z.boolean(),
    grant: GrantViewSchema.nullable(),
    builtIn: z.boolean(),
    /** A built-in pack the app ships in a newer form. */
    update: z.string().nullable(),
  })
  .strict();
export type PackSummary = z.infer<typeof PackSummarySchema>;

export const BuiltInPackSchema = z
  .object({ id: PackIdSchema, name: z.string(), version: z.string(), summary: z.string() })
  .strict();
export type BuiltInPack = z.infer<typeof BuiltInPackSchema>;

export const TrustedKeySchema = z
  .object({ keyId: KeyIdSchema, name: z.string(), publicKey: z.string(), added: z.string() })
  .strict();
export type TrustedKey = z.infer<typeof TrustedKeySchema>;

export const PacksInfoSchema = z
  .object({
    packs: z.array(PackSummarySchema),
    /** The app's built-in packs that are not installed. */
    builtIn: z.array(BuiltInPackSchema),
    trustedKeys: z.array(TrustedKeySchema),
    /** Grants in the policy for packs that are no longer installed. */
    orphanGrants: z.array(z.string()),
    problem: z.string().optional(),
  })
  .strict();
export type PacksInfo = z.infer<typeof PacksInfoSchema>;

export const PackGrantSchema = z
  .object({
    inspection: InspectionIdSchema,
    /** What the person grants, per request; a request left out is not granted (only optional ones may be). */
    grants: z.array(z.object({ scope: z.string().max(100), values: z.array(z.string().max(4096)).max(50) }).strict()).max(60),
  })
  .strict();
export type PackGrant = z.infer<typeof PackGrantSchema>;

export const PackChooseSchema = z.object({ inspection: InspectionIdSchema, scope: z.string().max(100) }).strict();
export type PackChoose = z.infer<typeof PackChooseSchema>;

export const TrustKeySchema = z
  .object({ inspection: InspectionIdSchema, publicKey: z.string().max(2000), name: z.string().trim().min(1).max(100) })
  .strict();
export type TrustKey = z.infer<typeof TrustKeySchema>;

export const PackRunModeSchema = z.enum(['run', 'dry_run']);
export const PackRunSchema = z
  .object({
    pack: PackIdSchema,
    workflow: z.string().min(1).max(200),
    inputs: z.record(z.string().max(200), JsonValue),
    mode: PackRunModeSchema,
  })
  .strict();
export type PackRun = z.infer<typeof PackRunSchema>;

export const PackRunStartedSchema = z.object({ runId: RunIdSchema, workflow: z.string() }).strict();

export const PackTestResultsSchema = z
  .object({
    ok: z.boolean(),
    results: z.array(
      z
        .object({ name: z.string(), workflow: z.string(), ok: z.boolean(), status: z.string().nullable(), message: z.string().nullable() })
        .strict(),
    ),
  })
  .strict();
export type PackTestResults = z.infer<typeof PackTestResultsSchema>;

// ---------------------------------------------------------------- tables

export const TableSummarySchema = z.object({ table: TableNameSchema, rows: z.number().int(), updated: z.string().nullable() }).strict();
export type TableSummary = z.infer<typeof TableSummarySchema>;

export const TableRowSchema = z
  .object({ key: z.string(), row: z.record(z.string(), z.unknown()), created: z.string(), updated: z.string() })
  .strict();
export type TableRow = z.infer<typeof TableRowSchema>;

export const TablePageSchema = z
  .object({ table: TableNameSchema, total: z.number().int(), offset: z.number().int(), rows: z.array(TableRowSchema) })
  .strict();
export type TablePage = z.infer<typeof TablePageSchema>;

export const TablePageRequestSchema = z
  .object({ table: TableNameSchema, offset: z.number().int().min(0).max(10_000_000), orderBy: z.string().max(100).optional() })
  .strict();

export const RowSaveSchema = z
  .object({ table: TableNameSchema, key: RowKeySchema, row: z.record(z.string().max(100), JsonValue) })
  .strict();
export type RowSave = z.infer<typeof RowSaveSchema>;

export const RowRefSchema = z.object({ table: TableNameSchema, key: RowKeySchema }).strict();
