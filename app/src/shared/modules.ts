// The optional modules (docs/modules.md; docs/decisions/0016): what the Modules screen shows and sends.
//
// - The engine says which modules fit this computer (GET /v1/modules) and exactly what to download for
//   one (POST /v1/modules/<id>/plan). The main process downloads and installs it (main/modules/manager.ts).
// - Installing, changing the models of, and removing a module each need a click or a key press on the
//   button (the presence gate): the renderer cannot start a download of gigabytes by itself.
// - A module gives no permissions: its capabilities run only where a workflow's grants allow them.
import { z } from 'zod';

/** The ids of modules and their models (engine/src/ael/modules/manifest.py, _ID). */
export const MODULE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const ModuleIdSchema = z.string().max(64).regex(MODULE_ID);
export const ModelIdSchema = z.string().max(64).regex(MODULE_ID);

/** compatible: runs well; slow: runs, slowly (on the CPU, or short of memory); unsupported: does not run here. */
export const FitStateSchema = z.enum(['compatible', 'slow', 'unsupported']);
export type FitState = z.infer<typeof FitStateSchema>;

export const FitSchema = z.object({ state: FitStateSchema, variant: z.string().nullable(), reasons: z.array(z.string()) }).strict();
export type Fit = z.infer<typeof FitSchema>;

export const LicenceSchema = z.object({ name: z.string(), url: z.string() }).strict();

export const ModuleModelSchema = z
  .object({
    id: ModelIdSchema,
    name: z.string(),
    summary: z.string(),
    capabilities: z.array(z.string()),
    default: z.boolean(),
    /** False for a model AEL lists but has not run end to end on a real computer. */
    verified: z.boolean(),
    licence: LicenceSchema,
    /** The licence has terms the person must accept before the install starts. */
    acceptLicence: z.boolean(),
    downloadBytes: z.number().int().nonnegative(),
    fit: FitSchema,
    installed: z.boolean(),
  })
  .strict();
export type ModuleModel = z.infer<typeof ModuleModelSchema>;

export const ComponentSchema = z.object({ name: z.string(), licence: z.string(), url: z.string() }).strict();

export const InstalledModuleSchema = z
  .object({
    version: z.string(),
    variant: z.string(),
    accelerator: z.string(),
    models: z.array(ModelIdSchema),
    installedAt: z.string(),
  })
  .strict();

export const ModuleSchema = z
  .object({
    id: ModuleIdSchema,
    version: z.string(),
    name: z.string(),
    summary: z.string(),
    description: z.string(),
    capabilities: z.array(z.string()),
    components: z.array(ComponentSchema),
    fit: FitSchema,
    /** job and server: Python modules; lsp: a language server for the code tools (no Python). */
    runtime: z.enum(['job', 'server', 'lsp']),
    /** What the chosen variant runs on: nvidia, amd, apple or cpu; null when nothing fits. */
    accelerator: z.string().nullable(),
    /** The Python packages and source archives, without models. */
    downloadBytes: z.number().int().nonnegative(),
    /** A language server's languages (typescript, tsx, javascript, python); empty for other modules. */
    languages: z.array(z.string()),
    /** Runtimes the install adds for modules besides Python and uv (Node.js for Pyright), not there yet: their
     * download, once for every module that needs them. */
    runtimeBytes: z.number().int().nonnegative(),
    models: z.array(ModuleModelSchema),
    installed: InstalledModuleSchema.nullable(),
    /** Installed, at another version than the app ships. */
    update: z.boolean(),
    /** Its server (ComfyUI) is running. */
    running: z.boolean(),
    /** A run is using it right now. */
    busy: z.boolean(),
  })
  .strict();
export type ModuleInfo = z.infer<typeof ModuleSchema>;

export const MachineSchema = z
  .object({
    target: z.string().nullable(),
    accelerator: z.string(),
    gpu: z.string(),
    vramGb: z.number(),
    memoryGb: z.number(),
    ramGb: z.number(),
    freeDiskBytes: z.number().nullable(),
  })
  .strict();

export const ModuleJobSchema = z
  .object({
    id: ModuleIdSchema,
    kind: z.enum(['install', 'remove']),
    /** runtime: Python and uv for modules; packages: the module's Python packages; files: archives and models. */
    phase: z.enum(['planning', 'runtime', 'packages', 'files', 'finishing']),
    message: z.string(),
    /** 0 to 1, or null while it cannot be told. */
    fraction: z.number().min(0).max(1).nullable(),
    doneBytes: z.number().nonnegative(),
    totalBytes: z.number().nonnegative(),
  })
  .strict();
export type ModuleJob = z.infer<typeof ModuleJobSchema>;

export const ModulesInfoSchema = z
  .object({
    /** False when the engine is not running: the list is empty and nothing can be installed. */
    available: z.boolean(),
    machine: MachineSchema.nullable(),
    modules: z.array(ModuleSchema),
    /** Manifests the engine could not read (a damaged app). */
    errors: z.array(z.string()),
    jobs: z.array(ModuleJobSchema),
    /** The last failed install or removal of each module, by id. */
    failures: z.record(z.string(), z.string()),
  })
  .strict();
export type ModulesInfo = z.infer<typeof ModulesInfoSchema>;

/** A licence to open in the browser: a model's, or one of the module's components' (by name). */
export const ModuleLicenceSchema = z
  .object({ id: ModuleIdSchema, model: ModelIdSchema.optional(), component: z.string().max(80).optional() })
  .strict()
  .refine((v) => (v.model === undefined) !== (v.component === undefined), { message: 'name a model or a component' });
export type ModuleLicence = z.infer<typeof ModuleLicenceSchema>;

/** Install a module, or change which of its models are installed: `models` is the whole set wanted. */
export const ModuleInstallSchema = z
  .object({
    id: ModuleIdSchema,
    models: z.array(ModelIdSchema).max(32),
    /** The models whose licence terms the person accepted in the form. */
    acceptLicences: z.array(ModelIdSchema).max(32),
  })
  .strict();
export type ModuleInstall = z.infer<typeof ModuleInstallSchema>;
