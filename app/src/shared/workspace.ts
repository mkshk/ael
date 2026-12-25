// The Workspace screen's view of the editor, its previews, servers and runtimes
// (docs/desktop-app.md, "Workspace"), as the main process reports it, and what the screen sends
// back: where the editor (or the preview on show) goes in the window.
import { z } from 'zod';
import { DocumentIdSchema } from './editor';

export const workspaceStates = ['closed', 'starting', 'ready', 'failed', 'stopping'] as const;
export const WorkspaceStateSchema = z.enum(workspaceStates);
export type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;

export const FolderPathSchema = z.string().min(1).max(4096);

export const RecentFolderSchema = z
  .object({
    path: FolderPathSchema,
    name: z.string().max(255),
    /** Milliseconds since the epoch. */
    openedAt: z.number().int().nonnegative(),
  })
  .strict();
export type RecentFolder = z.infer<typeof RecentFolderSchema>;

export const MAX_RECENT = 12;

export const PreviewIdSchema = z.string().regex(/^p[0-9]{1,9}$/);

/** A preview tab: a page of a local dev server, in its own sandboxed partition. */
export const PreviewTabSchema = z
  .object({
    id: PreviewIdSchema,
    url: z.string().max(8192),
    title: z.string().max(500),
    loading: z.boolean(),
    /** Why the page did not load. */
    error: z.string().max(500).optional(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
  })
  .strict();
export type PreviewTab = z.infer<typeof PreviewTabSchema>;

export const MAX_PREVIEWS = 8;

/** What the screen shows: the editor, or one preview. */
export const WorkspaceTabSchema = z.union([z.literal('editor'), PreviewIdSchema]);
export type WorkspaceTab = z.infer<typeof WorkspaceTabSchema>;

export const WorkspaceInfoSchema = z
  .object({
    state: WorkspaceStateSchema,
    /** The open folder, or null. */
    folder: FolderPathSchema.nullable(),
    name: z.string().max(255).nullable(),
    /** Why the editor did not start or stopped, in words a person can act on. */
    error: z.string().max(2000).optional(),
    recent: z.array(RecentFolderSchema).max(MAX_RECENT),
    previews: z.array(PreviewTabSchema).max(MAX_PREVIEWS),
    active: WorkspaceTabSchema,
  })
  .strict();
export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>;

/** A port that a program started in the editor's terminals listens on. */
export const WorkspaceServerSchema = z
  .object({
    port: z.number().int().min(1).max(65535),
    pid: z.number().int().positive(),
    /** The listening program's name (node, python3, ...). */
    name: z.string().max(255),
    /** The terminal or task it runs in (Theia's id). */
    terminalId: z.number().int().nonnegative(),
    url: z.string().max(64),
  })
  .strict();
export type WorkspaceServer = z.infer<typeof WorkspaceServerSchema>;

/** A local address for a preview: http(s) on localhost, 127.x or [::1]; a bare port means http://localhost:<port>/. */
export const PreviewAddressSchema = z.string().min(1).max(8192);

export const PreviewActionSchema = z.enum(['back', 'forward', 'reload', 'devtools', 'browser']);
export type PreviewAction = z.infer<typeof PreviewActionSchema>;

export const RuntimeIdSchema = z.enum(['node', 'python', 'uv']);
export type RuntimeId = z.infer<typeof RuntimeIdSchema>;

/** A managed runtime for the Workspace terminals (catalog/runtimes.json, "workspace"). */
export const RuntimeInfoSchema = z
  .object({
    id: RuntimeIdSchema,
    name: z.string(),
    version: z.string(),
    licence: z.string(),
    /** Download size of the archive. */
    sizeBytes: z.number().int().nonnegative(),
    state: z.enum(['not-installed', 'installing', 'installed', 'failed', 'unavailable']),
    /** Bytes downloaded so far, while installing. */
    doneBytes: z.number().int().nonnegative().optional(),
    error: z.string().max(2000).optional(),
  })
  .strict();
export type RuntimeInfo = z.infer<typeof RuntimeInfoSchema>;

/** Git on this machine, as the editor's terminals and its git extension find it. */
export const GitInfoSchema = z.discriminatedUnion('found', [
  z.object({ found: z.literal(true), version: z.string().max(200), path: z.string().max(4096) }).strict(),
  z.object({ found: z.literal(false), help: z.enum(['windows', 'macos', 'linux']) }).strict(),
]);
export type GitInfo = z.infer<typeof GitInfoSchema>;

export const RuntimesViewSchema = z
  .object({
    runtimes: z.array(RuntimeInfoSchema),
    git: GitInfoSchema,
    /** Installed or removed since the editor server started: new terminals need a restart. */
    restartNeeded: z.boolean(),
  })
  .strict();
export type RuntimesView = z.infer<typeof RuntimesViewSchema>;

const coordinate = z.number().int().min(0).max(100_000);

/** The editor area of the Workspace screen in the window, in CSS pixels; null hides the editor. */
export const PlacementSchema = z.object({ x: coordinate, y: coordinate, width: coordinate, height: coordinate }).strict().nullable();
export type Placement = z.infer<typeof PlacementSchema>;

/** The app's theme choice; the main process applies it to every page, the editor's too. */
export const ThemeChoiceSchema = z.enum(['system', 'light', 'dark']);
export type ThemeChoice = z.infer<typeof ThemeChoiceSchema>;

/** Where the editor's AEL commands ask the app to go. */
export const NavigateSchema = z.discriminatedUnion('to', [
  z.object({ to: z.literal('approvals') }).strict(),
  z.object({ to: z.literal('editor'), doc: DocumentIdSchema }).strict(),
  /** A run an automation started (a notification was clicked; main/background.ts). */
  z.object({ to: z.literal('run'), runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict(),
]);
export type Navigate = z.infer<typeof NavigateSchema>;

// ---- The coding agent (engine/examples/coding_agent.ael; docs/SECURITY.md in the engine, D9) ----

/** One request to the agent: a run of the coding agent workflow in the open folder. */
export const AgentTurnSchema = z
  .object({
    id: z.string().regex(/^t[0-9a-f]{12}$/),
    request: z.string().max(20_000),
    runId: z.string().min(1).max(200),
    startedAt: z.number(),
  })
  .strict();
export type AgentTurn = z.infer<typeof AgentTurnSchema>;

export const MAX_AGENT_TURNS = 50;

export const AgentInfoSchema = z
  .object({
    /** The open folder, or null. */
    folder: FolderPathSchema.nullable(),
    /** The policy lets the agent work in this folder ([workspace] folders). */
    allowed: z.boolean(),
    /** The command rules the app wrote ([workspace] allow). */
    rules: z.array(z.string().max(8000)),
    turns: z.array(AgentTurnSchema).max(MAX_AGENT_TURNS),
    /** Why the agent cannot start (the policy cannot be read, the engine is not ready). */
    problem: z.string().max(2000).optional(),
  })
  .strict();
export type AgentInfo = z.infer<typeof AgentInfoSchema>;

export const AgentRequestSchema = z.string().trim().min(1).max(20_000);

/** What a command allow rule may hold: the engine's plain words (engine/src/ael/terminal.py, WORD). */
const PLAIN_WORD = /^[A-Za-z0-9_./:=@+,-]+$/;

/** True if `command` can be an allow rule as it is: plain words only (no operators, quotes or globs). */
export function isPlainCommand(command: string): boolean {
  if (command.length > 8000) return false;
  const words = command.trim().split(/[ \t]+/);
  return words[0] !== '' && words.every((w) => PLAIN_WORD.test(w));
}
export const AgentCommandSchema = z.string().min(1).max(8000);
export const AgentTurnIdSchema = z.string().regex(/^t[0-9a-f]{12}$/);
