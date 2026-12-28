// Computer use (docs/decisions/0012): what Settings → "Computer use", the overlay's banner and the
// approval card read from the main process. The screen is seen and acted on by the app's helper
// process, only for runs whose session the person approved; screenshots stay in the data folder.
import { z } from 'zod';

/** The model offered for computer use when no `computer` role is set (catalog/models.json). */
export const COMPUTER_MODEL = 'qwen3-vl:8b-instruct-q4_K_M';

/** The default stop key, held by the main process while a session is active (Electron accelerator syntax). */
export const STOP_HOTKEY = 'Control+Alt+Shift+Escape';

/** The stop keys Settings offers: three modifiers or Alt+Shift, with a key no app types by itself. Not Ctrl+Shift+Esc
 *  (Windows opens Task Manager) and not Ctrl+Alt+Backspace (some X servers quit on it). */
export const STOP_KEYS = [STOP_HOTKEY, 'Control+Alt+Shift+Space', 'Control+Alt+Shift+F12', 'Control+Alt+Shift+End', 'Alt+Shift+Escape'] as const;
export const StopKeySchema = z.enum(STOP_KEYS);
export type StopKey = z.infer<typeof StopKeySchema>;

export const RetentionSchema = z.union([z.literal(1), z.literal(7), z.literal(30)]);
export type Retention = z.infer<typeof RetentionSchema>;

export const ComputerSessionViewSchema = z
  .object({
    runId: z.string(),
    node: z.string(),
    apps: z.array(z.string()),
    minutes: z.number().int().positive(),
    endsAt: z.number(),
  })
  .strict();
export type ComputerSessionView = z.infer<typeof ComputerSessionViewSchema>;

export const ComputerInfoSchema = z
  .object({
    /** x11, wayland, windows or macos once the helper has said hello; null before, or when it cannot start. */
    backend: z.string().nullable(),
    accessibility: z.boolean(),
    /** Why the accessibility tree is off, when it is (Linux: the accessibility bus is not enabled). */
    accessibilityNote: z.string().nullable(),
    /** macOS: Accessibility and Screen Recording, as the helper found them. */
    permissions: z.record(z.string(), z.boolean()).nullable(),
    /** Why computer use cannot run here (Wayland, no display, no engine Python). */
    problem: z.string().nullable(),
    platform: z.string(),
    sessions: z.array(ComputerSessionViewSchema),
    hotkey: z.string(),
    /** False when another program holds the stop key: Stop is then only on the banner. */
    hotkeyRegistered: z.boolean(),
    retentionDays: RetentionSchema,
    /** The model role computer use grounds with: computer, else vision; null when neither is set. */
    model: z.object({ role: z.enum(['computer', 'vision']), model: z.string() }).strict().nullable(),
    /** The download offered for the computer role, while none is set (null once it is). */
    offer: z.object({ model: z.string(), sizeBytes: z.number().int().positive() }).strict().nullable(),
  })
  .strict();
export type ComputerInfo = z.infer<typeof ComputerInfoSchema>;

const Box = z.tuple([z.number(), z.number(), z.number(), z.number()]);

export const ShotRequestSchema = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/), box: Box }).strict();
export type ShotRequest = z.infer<typeof ShotRequestSchema>;

export const ShotViewSchema = z
  .object({
    url: z.string().startsWith('data:image/jpeg;base64,'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** Where the target is, in the crop's pixels. */
    mark: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
  })
  .strict();
export type ShotView = z.infer<typeof ShotViewSchema>;

export const PermissionPaneSchema = z.enum(['accessibility', 'screen']);
export type PermissionPane = z.infer<typeof PermissionPaneSchema>;
