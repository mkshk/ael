// The setup wizard's IPC types (docs/desktop-app.md, "Setup"): the machine report from the
// engine's doctor, the plans the wizard proposes, the install request and its progress, and
// the state of what is installed.
import { z } from 'zod';

export const TierIdSchema = z.enum(['T0', 'T1', 'T2', 'T3']);
export type TierId = z.infer<typeof TierIdSchema>;

/** `computer` grounds computer use (docs/decisions/0012); setup offers it on first use, not in its plans. */
export const RoleSchema = z.enum(['default', 'vision', 'coder', 'embed', 'computer']);
export type Role = z.infer<typeof RoleSchema>;
export const ROLES: readonly Role[] = RoleSchema.options;

/** An Ollama model reference as the catalog names it, for example `qwen3.5:9b-q4_K_M`. */
export const ModelRefSchema = z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,80}:[A-Za-z0-9._-]{1,80}$/);

const bytes = z.number().int().nonnegative().nullable();

export const GpuSchema = z
  .object({
    vendor: z.string(),
    name: z.string().nullable(),
    vramBytes: bytes,
    unifiedMemoryBytes: bytes,
    driver: z.string().nullable(),
    cuda: z.string().nullable(),
    metal: z.string().nullable(),
    usable: z.boolean(),
    note: z.string().nullable(),
  })
  .strict();
export type Gpu = z.infer<typeof GpuSchema>;

/** `GET /v1/doctor` as the UI uses it (engine/docs/DOCTOR.md). */
export const MachineSchema = z
  .object({
    os: z
      .object({
        system: z.string(),
        name: z.string(),
        version: z.string().nullable(),
        arch: z.string(),
        wsl: z.boolean(),
        translated: z.boolean(),
      })
      .strict(),
    cpu: z
      .object({
        model: z.string().nullable(),
        cores: z.number().int().nullable(),
        threads: z.number().int().nullable(),
        avx2: z.boolean().nullable(),
      })
      .strict(),
    memory: z.object({ totalBytes: bytes, availableBytes: bytes }).strict(),
    disk: z.object({ path: z.string(), totalBytes: bytes, freeBytes: bytes }).strict(),
    gpus: z.array(GpuSchema),
    containers: z
      .object({
        docker: z.object({ present: z.boolean(), running: z.boolean(), version: z.string().nullable() }).strict(),
        podman: z.object({ present: z.boolean(), version: z.string().nullable() }).strict(),
      })
      .strict(),
    display: z.object({ server: z.string(), xwayland: z.boolean() }).strict(),
    ollama: z
      .object({
        binary: z.string().nullable(),
        servers: z.array(
          z
            .object({ url: z.string(), source: z.string(), version: z.string().nullable(), models: z.array(z.string()) })
            .strict(),
        ),
        notProbed: z.array(z.string()),
      })
      .strict(),
    tier: z
      .object({ id: TierIdSchema, accelerator: z.string(), reason: z.string(), describe: z.string() })
      .strict(),
    warnings: z.array(z.string()),
  })
  .strict();
export type Machine = z.infer<typeof MachineSchema>;

export const PlanChoiceSchema = z.enum(['recommended', 'minimal', 'custom']);
export type PlanChoice = z.infer<typeof PlanChoiceSchema>;

export const OllamaModeSchema = z.enum(['managed', 'existing']);
export type OllamaMode = z.infer<typeof OllamaModeSchema>;

export const PlanItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(['ollama', 'postgres', 'model']),
    label: z.string(),
    detail: z.string(),
    /** What a fresh install downloads. */
    downloadBytes: z.number().int().nonnegative(),
    /** Disk it takes once installed. */
    diskBytes: z.number().int().nonnegative(),
    licence: z.string(),
    /** Already there: nothing to download. */
    present: z.boolean(),
  })
  .strict();
export type PlanItem = z.infer<typeof PlanItemSchema>;

export const PlanSchema = z
  .object({
    choice: PlanChoiceSchema,
    tier: TierIdSchema,
    roles: z.array(z.object({ role: RoleSchema, model: ModelRefSchema }).strict()),
    postgres: z.boolean(),
    ollama: OllamaModeSchema,
    items: z.array(PlanItemSchema),
    downloadBytes: z.number().int().nonnegative(),
    diskBytes: z.number().int().nonnegative(),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;

export const CatalogModelSchema = z
  .object({
    name: ModelRefSchema,
    family: z.string(),
    licence: z.string(),
    uses: z.array(z.string()),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

/** What the wizard offers on this machine. */
export const ProposalSchema = z
  .object({
    machine: MachineSchema,
    tier: TierIdSchema,
    /** null on a platform AEL cannot provision (for example Linux on ARM). */
    target: z.string().nullable(),
    recommended: PlanSchema,
    minimal: PlanSchema,
    /** Models Custom may pick from, smallest first. */
    models: z.array(CatalogModelSchema),
    /** An Ollama already running on this machine that AEL could use instead of its own. */
    existingOllama: z.object({ url: z.string(), version: z.string().nullable(), models: z.array(z.string()) }).strict().nullable(),
    modelsDir: z.string(),
    freeBytes: bytes,
    catalogVersion: z.string(),
  })
  .strict();
export type Proposal = z.infer<typeof ProposalSchema>;

export const InstallRequestSchema = z
  .object({
    choice: PlanChoiceSchema,
    /** For custom only: a model per role; null leaves the role out. `default` and `embed` are required. */
    roles: z.partialRecord(RoleSchema, ModelRefSchema.nullable()).optional(),
    postgres: z.boolean().optional(),
    ollama: OllamaModeSchema,
  })
  .strict();
export type InstallRequest = z.infer<typeof InstallRequestSchema>;

export const StepStateSchema = z.enum(['pending', 'running', 'done', 'skipped', 'failed', 'paused']);
export type StepState = z.infer<typeof StepStateSchema>;

export const StepSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    state: StepStateSchema,
    detail: z.string().optional(),
    bytesDone: z.number().nonnegative().optional(),
    bytesTotal: z.number().nonnegative().optional(),
    /** Bytes per second over the last few seconds. */
    rate: z.number().nonnegative().optional(),
  })
  .strict();
export type Step = z.infer<typeof StepSchema>;

export const InstallStatusSchema = z.enum(['idle', 'running', 'pausing', 'paused', 'failed', 'cancelled', 'done']);
export type InstallStatus = z.infer<typeof InstallStatusSchema>;

export const ProgressSchema = z
  .object({
    status: InstallStatusSchema,
    steps: z.array(StepSchema),
    error: z.object({ code: z.string(), message: z.string() }).strict().optional(),
  })
  .strict();
export type Progress = z.infer<typeof ProgressSchema>;

/** The `[models]` change the wizard proposes, applied only with a click (presence). */
export const PolicyChangeSchema = z
  .object({
    /** The section as it is now, or null if the policy has none. */
    before: z.string().nullable(),
    after: z.string(),
    /** True when the policy already says this: nothing to apply. */
    applied: z.boolean(),
  })
  .strict();
export type PolicyChange = z.infer<typeof PolicyChangeSchema>;

export const ServiceStateSchema = z.enum(['absent', 'stopped', 'starting', 'running', 'failed']);
export type ServiceState = z.infer<typeof ServiceStateSchema>;

export const SetupStatusSchema = z.enum(['new', 'skipped', 'incomplete', 'ready']);
export type SetupStatus = z.infer<typeof SetupStatusSchema>;

export const SetupViewSchema = z
  .object({
    status: SetupStatusSchema,
    tier: TierIdSchema.nullable(),
    choice: PlanChoiceSchema.nullable(),
    roles: z.array(z.object({ role: RoleSchema, model: ModelRefSchema }).strict()),
    ollama: z
      .object({
        mode: z.enum(['managed', 'existing', 'none']),
        state: ServiceStateSchema,
        version: z.string().nullable(),
        url: z.string().nullable(),
        error: z.string().nullable(),
      })
      .strict(),
    postgres: z
      .object({ state: ServiceStateSchema, version: z.string().nullable(), error: z.string().nullable() })
      .strict(),
    models: z.array(z.object({ name: ModelRefSchema, sizeBytes: z.number().int().nonnegative(), warmed: z.boolean() }).strict()),
    store: z.enum(['sqlite', 'postgres']),
    /** False when the OS gives AEL no protected storage for secrets (Linux without a keyring). */
    secretsProtected: z.boolean(),
    policy: PolicyChangeSchema.nullable(),
    dataDir: z.string(),
    modelsDir: z.string(),
    progress: ProgressSchema,
  })
  .strict();
export type SetupView = z.infer<typeof SetupViewSchema>;

export const ResetResultSchema = z.object({ removed: z.array(z.string()), kept: z.array(z.string()) }).strict();
export type ResetResult = z.infer<typeof ResetResultSchema>;
