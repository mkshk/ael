// Automations: workflows that run on a schedule, when a file lands in a folder, when a webhook is
// called, or when mail arrives (engine `[[triggers]]`, docs/decisions/0014, items 7–13). What the
// Automations screen shows and sends. A webhook's token is shown once, when it is made: the policy
// keeps only its SHA-256.
import { z } from 'zod';

/** The engine's trigger names (engine/src/ael/triggers.py, NAME). */
export const TRIGGER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const TriggerNameSchema = z.string().regex(TRIGGER_NAME);
export const INPUT_NAME = /^[a-z_][a-z0-9_]*$/;

export const TriggerKindSchema = z.enum(['schedule', 'folder', 'webhook', 'mail']);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

const JsonValue: z.ZodType<unknown> = z.lazy(() => z.union([z.string(), z.number(), z.boolean(), z.array(JsonValue), z.record(z.string(), JsonValue)]));

export const TriggerSummarySchema = z
  .object({
    name: TriggerNameSchema,
    kind: TriggerKindSchema,
    on: z.boolean(),
    workflow: z.string(),
    entry: z.string().nullable(),
    inputs: z.record(z.string(), z.unknown()),
    input: z.string().nullable(),
    schedule: z.string().nullable(),
    folder: z.string().nullable(),
    pattern: z.string().nullable(),
    recursive: z.boolean(),
    mail: z.object({ account: z.string(), folder: z.string().nullable() }).nullable(),
    /** webhook: where to POST. */
    url: z.string().nullable(),
    fired: z.number(),
    lastFired: z.string().nullable(),
    lastRun: z.object({ id: z.string(), status: z.string() }).nullable(),
    skipped: z.array(z.string()),
    missed: z.array(z.string()),
    problem: z.string().nullable(),
    /** The workflow file changed since the automation was saved: it waits until confirmed again. */
    changed: z.boolean(),
    next: z.string().nullable(),
  })
  .strict();
export type TriggerSummary = z.infer<typeof TriggerSummarySchema>;

export const AutomationsInfoSchema = z
  .object({
    paused: z.boolean(),
    webhookPort: z.number(),
    webhooksListening: z.boolean(),
    triggers: z.array(TriggerSummarySchema),
    /** Mail accounts a mail trigger can watch. */
    mailAccounts: z.array(z.string()),
    /** Start AEL when the person logs in (Settings, the tray). */
    openAtLogin: z.boolean(),
    problem: z.string().optional(),
  })
  .strict();
export type AutomationsInfo = z.infer<typeof AutomationsInfoSchema>;

export const WorkflowInputSchema = z.object({ name: z.string(), type: z.string(), required: z.boolean() }).strict();
export type WorkflowInput = z.infer<typeof WorkflowInputSchema>;

/** A workflow file the person chose: its inputs, read by compiling it. */
export const WorkflowFileSchema = z
  .object({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    workflows: z.array(z.object({ name: z.string(), inputs: z.array(WorkflowInputSchema) }).strict()),
  })
  .strict();
export type WorkflowFile = z.infer<typeof WorkflowFileSchema>;

export const TriggerSaveSchema = z
  .object({
    name: TriggerNameSchema,
    kind: TriggerKindSchema,
    on: z.boolean().default(true),
    /** The workflow file's absolute path; main takes its SHA-256 when saving. */
    workflow: z.string().min(1).max(4096),
    entry: z.string().regex(INPUT_NAME).optional(),
    inputs: z.record(z.string().regex(INPUT_NAME), JsonValue).default({}),
    /** folder and mail: the workflow input that gets the file's path or the message's id. */
    input: z.string().regex(INPUT_NAME).optional(),
    schedule: z.string().max(200).optional(),
    folder: z.string().max(4096).optional(),
    pattern: z.string().max(200).optional(),
    recursive: z.boolean().optional(),
    account: z.string().max(32).optional(),
    mailbox: z.string().max(200).optional(),
  })
  .strict();
export type TriggerSave = z.infer<typeof TriggerSaveSchema>;

/** What saving an automation gives back: the new state, and for a new webhook its token, once. */
export const TriggerSavedSchema = z.object({ info: AutomationsInfoSchema, token: z.string().nullable() }).strict();
export type TriggerSaved = z.infer<typeof TriggerSavedSchema>;
