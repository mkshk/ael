// The Workspace screen's view of the editor (docs/desktop-app.md, "Workspace"), as the main
// process reports it, and what the screen sends back: where the editor goes in the window.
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

export const WorkspaceInfoSchema = z
  .object({
    state: WorkspaceStateSchema,
    /** The open folder, or null. */
    folder: FolderPathSchema.nullable(),
    name: z.string().max(255).nullable(),
    /** Why the editor did not start or stopped, in words a person can act on. */
    error: z.string().max(2000).optional(),
    recent: z.array(RecentFolderSchema).max(MAX_RECENT),
  })
  .strict();
export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>;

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
]);
export type Navigate = z.infer<typeof NavigateSchema>;
