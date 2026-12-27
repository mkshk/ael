// The Assistant's history from before M13 (docs/decisions/0015), read once to move it into Tasks
// (main/tasks.ts, docs/decisions/0022), and the saved tools' shapes, which "Save as a tool" uses.
import { z } from 'zod';
import { DiagnosticSchema, MAX_SOURCE_CHARS } from './editor';
import { RunIdSchema } from './views';

/** An objective in the Assistant's history file (assistant/history.json), as M12 wrote it. */
export const AssistantItemSchema = z
  .object({
    id: z.string().regex(/^a[0-9a-f]{12}$/),
    objective: z.string().max(4000),
    mode: z.enum(['task', 'tool']),
    created: z.string(),
    updated: z.string(),
    status: z.enum(['editing', 'drafting', 'ready', 'failed']),
    source: z.string().max(MAX_SOURCE_CHARS).nullable(),
    model: z.string().nullable(),
    error: z.string().nullable(),
    attempts: z.array(z.object({ round: z.number().int(), mode: z.string(), errors: z.number().int(), warnings: z.number().int(), seconds: z.number() }).strict()).max(10),
    runs: z.array(z.object({ runId: RunIdSchema, mode: z.enum(['run', 'dry_run']), at: z.string() }).strict()).max(50),
    tool: z.string().nullable(),
  })
  .strict();
export type AssistantItem = z.infer<typeof AssistantItemSchema>;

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
