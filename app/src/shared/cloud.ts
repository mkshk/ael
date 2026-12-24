// Cloud model providers (plan D8, bring your own key): what Settings → Models → "Cloud providers"
// shows and sends. Local is the default everywhere. A key never crosses to the renderer: only
// whether one is saved.
import { z } from 'zod';

/** The providers Settings offers. An OpenAI-compatible cloud server is set up in the policy (docs/desktop-app.md). */
export const CloudProviderSchema = z.enum(['anthropic']);
export type CloudProvider = z.infer<typeof CloudProviderSchema>;

/**
 * Current Claude models, from Anthropic's model list as of 2026-12-23. The first is the default.
 * The engine's anthropic client asks these for server-side refusal fallbacks (engine docs/MODELS.md).
 */
export const ANTHROPIC_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
] as const;
export const CloudModelSchema = z.enum(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
export type CloudModel = z.infer<typeof CloudModelSchema>;

/** A role name as the policy writes it. */
const RoleNameSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/);

export const CloudRoleSchema = z
  .object({
    name: z.string(),
    model: z.string(),
    provider: z.string(),
    /** The role may send data off this machine (the engine's answer). */
    remote: z.boolean(),
    /** The role uses a cloud provider (Anthropic). */
    cloud: z.boolean(),
    /** False for the coding agent's `coder` role when the policy has none yet (a minimal setup). */
    present: z.boolean(),
  })
  .strict();
export type CloudRole = z.infer<typeof CloudRoleSchema>;

export const CloudInfoSchema = z
  .object({
    /** False where the OS offers no protected storage: a saved key is then only as private as its file. */
    keysProtected: z.boolean(),
    keys: z.object({ anthropic: z.boolean() }).strict(),
    /** The roles a cloud provider can serve: the policy's chat roles (not embed). */
    roles: z.array(CloudRoleSchema),
    /** Every role that may send data off this machine, from the engine, however the policy says so. */
    remote: z.array(z.string()),
    /** Set when the policy or the engine cannot be read. */
    problem: z.string().optional(),
  })
  .strict();
export type CloudInfo = z.infer<typeof CloudInfoSchema>;

export const CloudKeySchema = z.object({ provider: CloudProviderSchema, key: z.string().min(1).max(1024) }).strict();
export type CloudKey = z.infer<typeof CloudKeySchema>;

export const CloudUseSchema = z.object({ role: RoleNameSchema, use: z.union([z.literal('local'), CloudModelSchema]) }).strict();
export type CloudUse = z.infer<typeof CloudUseSchema>;
