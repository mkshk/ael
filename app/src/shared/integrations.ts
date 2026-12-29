// API keys for http.request and MCP servers (engine `[keys]` and `[mcp.servers.*]`;
// docs/decisions/0014-integrations-and-triggers.md): what Settings → API keys and Settings → MCP servers
// show and send. A key's value, a sign-in's tokens and a registered client's secret never cross to the
// renderer: only whether one is saved.
import { z } from 'zod';

/** The engine's key names (engine/src/ael/keys.py, NAME). */
export const KEY_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const KeyNameSchema = z.string().regex(KEY_NAME);

/** The engine's MCP server names (engine/src/ael/mcp.py, NAME), at most 32 characters here. */
export const SERVER_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const ServerNameSchema = z.string().regex(SERVER_NAME);

/**
 * The environment variable a terminal command may get a key in (engine/src/ael/keys.py, ENV_VAR and RESERVED_VARS;
 * decision 0026, item 4). The engine checks again and refuses a few more.
 */
export const COMMAND_ENV = /^[A-Z_][A-Z0-9_]{1,63}$/;
const RESERVED_ENV = /^(AEL_|LD_|DYLD_|BASH_FUNC_)|^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|TEMP|TMP|PWD|LANG|TERM|NODE_OPTIONS|PYTHONPATH|PYTHONHOME|GIT_SSH_COMMAND|COMSPEC|SYSTEMROOT|PATHEXT|APPDATA|USERPROFILE)$/;
export const CommandEnvSchema = z
  .string()
  .regex(COMMAND_ENV)
  .refine((name) => !RESERVED_ENV.test(name), { message: 'AEL keeps that variable for itself: choose another name.' });

/** An HTTP field name (RFC 9110, 5.6.2). */
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

export const ApiKeySummarySchema = z
  .object({
    name: KeyNameSchema,
    /** URL patterns the key may be sent to. */
    urls: z.array(z.string()),
    header: z.string(),
    prefix: z.string(),
    /** The variable a terminal command you approve may get it in, if you chose one. */
    env: z.string().nullable(),
    /** Whether its value is saved. */
    set: z.boolean(),
    /** MCP servers that sign in with it. */
    usedBy: z.array(z.string()),
  })
  .strict();
export type ApiKeySummary = z.infer<typeof ApiKeySummarySchema>;

export const ApiKeySaveSchema = z
  .object({
    name: KeyNameSchema,
    urls: z.array(z.string().min(1).max(500)).min(1).max(20),
    header: z.string().regex(HEADER_NAME).optional(),
    prefix: z.string().max(40).regex(/^[^\r\n]*$/).optional(),
    /** The variable a terminal command may get it in; left out, commands cannot have it. */
    env: CommandEnvSchema.optional(),
    /** The key itself; left out to keep the saved one. */
    secret: z.string().min(1).max(8192).optional(),
  })
  .strict();
export type ApiKeySave = z.infer<typeof ApiKeySaveSchema>;

export const EffectSchema = z.enum(['read', 'write', 'external', 'irreversible']);
export type Effect = z.infer<typeof EffectSchema>;

export const McpToolSchema = z
  .object({
    capability: z.string(),
    tool: z.string(),
    effect: z.string(),
    description: z.string(),
  })
  .strict();
export type McpTool = z.infer<typeof McpToolSchema>;

export const McpAuthSchema = z.enum(['none', 'key', 'oauth']);
export type McpAuth = z.infer<typeof McpAuthSchema>;

export const McpServerSummarySchema = z
  .object({
    name: ServerNameSchema,
    transport: z.enum(['stdio', 'http']),
    /** The URL, or the program and its arguments. */
    where: z.string(),
    /** Calls leave this computer. */
    remote: z.boolean(),
    command: z.array(z.string()),
    url: z.string().nullable(),
    auth: McpAuthSchema,
    key: z.string().nullable(),
    timeoutMs: z.number(),
    trustAnnotations: z.boolean(),
    /** The person's classification of each tool, which wins over the server's annotations. */
    effects: z.record(z.string(), z.string()),
    granted: z.boolean(),
    /** When its tools were last synced, or null. */
    synced: z.string().nullable(),
    tools: z.array(McpToolSchema),
    /** oauth: whether the app holds a sign-in for it. */
    signedIn: z.boolean(),
    /** oauth: the server asked for more access than the sign-in has. */
    needsSignIn: z.boolean(),
    /** The catalogue entry it was added from, or null. */
    catalog: z.string().nullable(),
    /** A local catalogue server: whether its files are installed. */
    installed: z.boolean().nullable(),
  })
  .strict();
export type McpServerSummary = z.infer<typeof McpServerSummarySchema>;

export const McpServerSaveSchema = z
  .object({
    name: ServerNameSchema,
    transport: z.enum(['stdio', 'http']),
    /** stdio: the program and its arguments (never run through a shell). */
    command: z.array(z.string().min(1).max(4096)).max(64).optional(),
    /** http: https, or plain http to this computer. */
    url: z.string().max(2000).optional(),
    auth: McpAuthSchema.default('none'),
    /** auth key: the name of a key in Settings → API keys. */
    key: KeyNameSchema.optional(),
    /** auth key: a new value for that key (made with the server's origin as its only URL if it is new). */
    secret: z.string().min(1).max(8192).optional(),
    /** auth oauth: the person's own OAuth client ID, for servers that do not register AEL by themselves. */
    clientId: z.string().max(500).optional(),
    timeoutS: z.number().int().min(1).max(600).optional(),
    trustAnnotations: z.boolean().default(false),
  })
  .strict();
export type McpServerSave = z.infer<typeof McpServerSaveSchema>;

export const McpEffectsSchema = z
  .object({ name: ServerNameSchema, effects: z.record(z.string().min(1).max(200), EffectSchema) })
  .strict();
export type McpEffects = z.infer<typeof McpEffectsSchema>;

export const McpCheckSchema = z
  .object({
    name: z.string(),
    era: z.string(),
    version: z.string(),
    server: z.object({ name: z.string(), version: z.string() }),
    synced: z.string().nullable(),
    tools: z.array(z.object({ tool: z.string(), status: z.enum(['same', 'changed', 'new', 'gone']) })),
    /** Tools left out of the manifest, and why (the engine's `excluded`, a map from tool to reason). */
    excluded: z.array(z.object({ tool: z.string(), reason: z.string() }).strict()),
    drift: z.boolean(),
  })
  .strict();
export type McpCheck = z.infer<typeof McpCheckSchema>;

export const CatalogEntrySchema = z
  .object({
    id: ServerNameSchema,
    name: z.string(),
    publisher: z.string(),
    description: z.string(),
    kind: z.enum(['remote', 'local']),
    url: z.string().nullable(),
    auth: McpAuthSchema,
    keyHelp: z.string().nullable(),
    docs: z.string().nullable(),
    /** local: the npm package and its version, licence, source and size on disk. */
    package: z.string().nullable(),
    version: z.string().nullable(),
    licence: z.string().nullable(),
    source: z.string().nullable(),
    sizeBytes: z.number().nullable(),
    /** local: asks for a folder (the filesystem server). */
    asksFolder: z.boolean(),
    /** Already added, under this name. */
    added: z.string().nullable(),
  })
  .strict();
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;

export const CatalogAddSchema = z
  .object({
    id: ServerNameSchema,
    name: ServerNameSchema,
    folder: z.string().max(4096).optional(),
    secret: z.string().min(1).max(8192).optional(),
  })
  .strict();
export type CatalogAdd = z.infer<typeof CatalogAddSchema>;

export const IntegrationsInfoSchema = z
  .object({
    keysProtected: z.boolean(),
    keys: z.array(ApiKeySummarySchema),
    servers: z.array(McpServerSummarySchema),
    catalog: z.array(CatalogEntrySchema),
    /** An MCP sign-in or a local install is in progress for this server. */
    busy: z.string().nullable(),
    problem: z.string().optional(),
  })
  .strict();
export type IntegrationsInfo = z.infer<typeof IntegrationsInfoSchema>;
