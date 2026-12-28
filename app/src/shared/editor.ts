// View models of the AEL editor (docs/desktop-app.md, "The editor"): the documents it has
// open, the engine's diagnostics, and what a run of the source needs.
//
// The renderer refers to a document only by its id. The main process holds the file path,
// which comes only from a native Open or Save dialog, so script in the page cannot name a
// file to read or write.
import { z } from 'zod';
import { EffectSchema, RunIdSchema } from './views';

export const DocumentIdSchema = z.string().regex(/^d[0-9a-f]{12}$/);

/** The longest source the editor opens, saves or sends to the engine (characters). */
export const MAX_SOURCE_CHARS = 1_000_000;
export const SourceSchema = z.string().max(MAX_SOURCE_CHARS);

export const EditorDocumentSchema = z
  .object({
    id: DocumentIdSchema,
    /** The file name, or "Untitled N". */
    name: z.string(),
    /** The folder of its file, for display; none for an untitled document. */
    folder: z.string().optional(),
    untitled: z.boolean(),
    /** It has changes that are not in its file (kept as a draft). */
    dirty: z.boolean(),
    /** Its file is gone or unreadable; the draft (if any) is what is left. */
    missing: z.boolean(),
    /** The working folder of its real runs, for display: chosen, or its file's folder. */
    workdir: z.string().optional(),
    /** The person chose the working folder (otherwise it follows the file). */
    workdirChosen: z.boolean(),
  })
  .strict();
export type EditorDocument = z.infer<typeof EditorDocumentSchema>;

export const DocumentContentSchema = z
  .object({ document: EditorDocumentSchema, source: SourceSchema })
  .strict();
export type DocumentContent = z.infer<typeof DocumentContentSchema>;

export const DraftSchema = z.object({ id: DocumentIdSchema, source: SourceSchema }).strict();
export type Draft = z.infer<typeof DraftSchema>;

/** One problem the engine's checker found (`ael check --json`). Lines and columns are 1-based. */
export const DiagnosticSchema = z
  .object({
    code: z.string(),
    severity: z.enum(['error', 'warning']),
    message: z.string(),
    /** 0 when the problem has no place in the source. */
    line: z.number().int().nonnegative(),
    col: z.number().int().nonnegative(),
    /** Exclusive. */
    endLine: z.number().int().nonnegative(),
    endCol: z.number().int().nonnegative(),
    hint: z.string().optional(),
  })
  .strict();
export type Diagnostic = z.infer<typeof DiagnosticSchema>;

export const CheckResultSchema = z
  .object({ ok: z.boolean(), diagnostics: z.array(DiagnosticSchema) })
  .strict();
export type CheckResult = z.infer<typeof CheckResultSchema>;

/** How the run form asks for an input and turns the text into a value (./inputs.ts). */
export const InputKindSchema = z.enum(['text', 'path', 'int', 'float', 'bool', 'duration', 'any', 'json']);
export type InputKind = z.infer<typeof InputKindSchema>;

export const WorkflowInputSchema = z
  .object({
    name: z.string(),
    /** The declared type, printed as AEL. */
    type: z.string(),
    kind: InputKindSchema,
    /** `T?`: null is a value. */
    optional: z.boolean(),
    /** No default: a real run must be given a value. */
    required: z.boolean(),
    /** The default, printed as AEL. */
    default: z.string().optional(),
  })
  .strict();
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/** The plan as data (POST /v1/compile `steps`), for the Assistant's plan card. */

export const NeedSchema = z
  .object({
    scope: z.string(),
    target: z.string().nullable(),
    literal: z.unknown().nullable(),
    /** granted, missing, depends (computed while the run runs), or null with a broken policy. */
    granted: z.enum(['granted', 'missing', 'depends']).nullable(),
  })
  .strict();
export type Need = z.infer<typeof NeedSchema>;

export const PlanStepSchema = z
  .object({
    id: z.string(),
    call: z.string().nullable(),
    kind: z.string(),
    effect: EffectSchema.nullable(),
    description: z.string().nullable(),
    /** An agent step's objective (a block of a task), as source text unless it is a fixed string. */
    objective: z.string().nullable(),
    needs: z.array(NeedSchema),
    approval: z.boolean().nullable(),
  })
  .strict();
export type PlanStep = z.infer<typeof PlanStepSchema>;

export const RunnableWorkflowSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    effect: EffectSchema,
    inputs: z.array(WorkflowInputSchema),
    /** The engine's plan: stages, effects and permissions, as text (`ael plan`). */
    plan: z.string(),
    /** The same plan as data, for the Assistant's plan card. */
    steps: z.array(PlanStepSchema).optional(),
    /** The sites the workflow acts on in AEL's browser (web.act): Start on the plan card grants them. */
    sites: z.array(z.string()).optional(),
  })
  .strict();
export type RunnableWorkflow = z.infer<typeof RunnableWorkflowSchema>;

/** The compiled source: the workflows it can run, or why it cannot. */
export const CompileResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), workflows: z.array(RunnableWorkflowSchema), diagnostics: z.array(DiagnosticSchema) }).strict(),
  z.object({ ok: z.literal(false), diagnostics: z.array(DiagnosticSchema) }).strict(),
]);
export type CompileResult = z.infer<typeof CompileResultSchema>;

export const StartModeSchema = z.enum(['run', 'dry_run']);
export type StartMode = z.infer<typeof StartModeSchema>;

/** Input values as JSON: what the engine checks against the declared types. */
const JsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValueSchema), z.record(z.string(), JsonValueSchema)]),
);

export const StartRunSchema = z
  .object({
    source: SourceSchema,
    workflow: z.string().min(1).max(200),
    inputs: z.record(z.string().max(200), JsonValueSchema),
    mode: StartModeSchema,
    /** The document the source came from: its working folder is used for a real run. */
    documentId: DocumentIdSchema.optional(),
  })
  .strict();
export type StartRun = z.infer<typeof StartRunSchema>;

export const StartedRunSchema = z
  .object({ runId: RunIdSchema, mode: StartModeSchema, workflow: z.string() })
  .strict();
export type StartedRun = z.infer<typeof StartedRunSchema>;
