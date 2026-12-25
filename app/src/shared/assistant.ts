// The Assistant (docs/decisions/0015, items 1 and 13): an objective in, the planner's draft out, then a
// plan card, runs, and "Save as a tool". History stays in the app's data folder.
import { z } from 'zod';
import { DiagnosticSchema, MAX_SOURCE_CHARS } from './editor';
import { RunIdSchema } from './views';

export const AssistantIdSchema = z.string().regex(/^a[0-9a-f]{12}$/);
export const AssistantModeSchema = z.enum(['task', 'tool']);
export type AssistantMode = z.infer<typeof AssistantModeSchema>;

export const MAX_OBJECTIVE = 4000;
export const MAX_HISTORY = 100;

export const AttemptSchema = z
  .object({ round: z.number().int(), mode: z.string(), errors: z.number().int(), warnings: z.number().int(), seconds: z.number() })
  .strict();

export const AssistantItemSchema = z
  .object({
    id: AssistantIdSchema,
    objective: z.string().max(MAX_OBJECTIVE),
    mode: AssistantModeSchema,
    created: z.string(),
    updated: z.string(),
    /** editing: typed, not drafted yet; drafting: the planner is writing; ready: a source that checks; failed. */
    status: z.enum(['editing', 'drafting', 'ready', 'failed']),
    source: z.string().max(MAX_SOURCE_CHARS).nullable(),
    model: z.string().nullable(),
    error: z.string().nullable(),
    attempts: z.array(AttemptSchema).max(10),
    runs: z.array(z.object({ runId: RunIdSchema, mode: z.enum(['run', 'dry_run']), at: z.string() }).strict()).max(50),
    /** The saved tool this became, if any. */
    tool: z.string().nullable(),
  })
  .strict();
export type AssistantItem = z.infer<typeof AssistantItemSchema>;

export const AssistantInfoSchema = z.object({ items: z.array(AssistantItemSchema) }).strict();
export type AssistantInfo = z.infer<typeof AssistantInfoSchema>;

export const AssistantSaveSchema = z
  .object({ id: AssistantIdSchema.optional(), objective: z.string().max(MAX_OBJECTIVE), mode: AssistantModeSchema })
  .strict();
export type AssistantSave = z.infer<typeof AssistantSaveSchema>;

export const AssistantRunSchema = z.object({ id: AssistantIdSchema, runId: RunIdSchema, mode: z.enum(['run', 'dry_run']) }).strict();
export const AssistantSourceSchema = z.object({ id: AssistantIdSchema, source: z.string().max(MAX_SOURCE_CHARS) }).strict();

// ---------------------------------------------------------------- saved tools (GET /v1/tools/...)

export const ToolNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

/** A workflow name as a tool name: snake_case, starting with a letter. */
export function toolNameOf(name: string): string {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+/g, '_')
    .replace(/_$/, '')
    .slice(0, 64);
  return snake || 'my_tool';
}

export const ToolPlanSchema = z
  .object({ name: z.string(), version: z.string(), previous: z.string().nullable(), change: z.enum(['new', 'given', 'major', 'minor', 'patch', 'same']) })
  .strict();
export type ToolPlan = z.infer<typeof ToolPlanSchema>;

export const ToolSaveSchema = z
  .object({
    name: ToolNameSchema,
    source: z.string().max(MAX_SOURCE_CHARS),
    /** The roster's name for it (the manifest's ui.display_name, 60 characters). */
    title: z.string().trim().max(60).optional(),
    /** One line under it (ui.summary, 160 characters). */
    summary: z.string().trim().max(160).optional(),
  })
  .strict();
export type ToolSave = z.infer<typeof ToolSaveSchema>;

export const ToolSavedSchema = z
  .object({ name: z.string(), version: z.string(), warnings: z.array(DiagnosticSchema) })
  .strict();

export const ToolVersionsSchema = z
  .object({ name: z.string(), versions: z.array(z.object({ version: z.string(), updated: z.string().nullable(), current: z.boolean() }).strict()) })
  .strict();
export type ToolVersions = z.infer<typeof ToolVersionsSchema>;

export const ToolVersionSchema = z
  .object({ name: z.string(), version: z.string(), source: z.string(), updated: z.string().nullable() })
  .strict();
export type ToolVersion = z.infer<typeof ToolVersionSchema>;

export const ToolVersionRefSchema = z.object({ name: ToolNameSchema, version: z.string().regex(/^\d+\.\d+\.\d+$/) }).strict();
