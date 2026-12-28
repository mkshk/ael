// What the engine asks the app's computer use to do (engine/src/ael/computer.py, docs/decisions/0012),
// what the helper process answers (engine/src/ael/hands), and the scope check both sides share.
//
// Jobs come from GET /v1/computer/jobs; the app answers each with POST /v1/computer/jobs/{id}:
//   observe  the app with the keyboard, its accessibility tree (tree: true), and a screenshot the app keeps
//            (`shot`); with `image`, that screenshot scaled for the vision model too
//   target   who is at a point (x and y null: who has the keyboard)
//   act      one click, typing, key combination, scroll or app to open; the helper checks the target again first
//   apps     the installed apps a name picks (computer.open_app's preview)
//   clipboard  read or write the clipboard's text: no session, the engine asked the person for each one
//   end      the run is over: so is its session (no answer)
import { z } from 'zod';

const RunId = z.string().min(1).max(200);
const JobId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const Coord = z.number().int().min(0).max(100_000);

export const ScopeSchema = z.object({
  apps: z.array(z.string().max(300)).max(100),
  deny_apps: z.array(z.string().max(300)).max(200),
  deny_titles: z.array(z.string().max(300)).max(200),
});
export type Scope = z.infer<typeof ScopeSchema>;

const ExpectSchema = z
  .object({
    pid: z.number().int().nullish(),
    element: z.object({ role: z.string().max(40).nullish(), name: z.string().max(300).nullish() }).nullish(),
  })
  .nullish();

export const ActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), x: Coord, y: Coord, button: z.enum(['left', 'right', 'middle']), count: z.number().int().min(1).max(3) }),
  z.object({ action: z.literal('type'), text: z.string().min(1).max(2000) }),
  z.object({ action: z.literal('key'), keys: z.array(z.string().min(1).max(20)).min(1).max(5) }),
  z.object({ action: z.literal('scroll'), x: Coord, y: Coord, dy: z.number().int().min(-50).max(50), dx: z.number().int().min(-50).max(50) }),
  z.object({ action: z.literal('open'), app: z.string().min(1).max(500) }),
]);

/** Characters one clipboard write may put, and one read returns (ael.computer.MAX_CLIPBOARD). */
export const MAX_CLIPBOARD = 100_000;
export type Action = z.infer<typeof ActionSchema>;

export const ComputerJobSchema = z.discriminatedUnion('op', [
  z.object({
    id: JobId,
    op: z.literal('observe'),
    run_id: RunId,
    scope: ScopeSchema,
    tree: z.boolean().optional(),
    image: z.object({ longest: z.number().int().min(64).max(4096), grid: z.number().int().min(1).max(64) }).nullish(),
    /** The display to show (from 1, as `displays` numbers them); else the one with the focused element. */
    display: z.number().int().min(1).max(16).nullish(),
  }),
  z.object({ id: JobId, op: z.literal('target'), run_id: RunId, scope: ScopeSchema, x: Coord.nullable(), y: Coord.nullable() }),
  z.object({ id: JobId, op: z.literal('act'), run_id: RunId, scope: ScopeSchema, action: ActionSchema, expect: ExpectSchema }),
  z.object({ id: JobId, op: z.literal('apps'), run_id: RunId, scope: ScopeSchema, query: z.string().min(1).max(200) }),
  z.object({ id: JobId, op: z.literal('clipboard'), run_id: RunId, scope: ScopeSchema.optional(), action: z.enum(['read', 'write']), text: z.string().min(1).max(MAX_CLIPBOARD).optional() }),
  z.object({ id: JobId, op: z.literal('end'), run_id: RunId }),
]);
export type ComputerJob = z.infer<typeof ComputerJobSchema>;

/** A display in the helper's coordinates (ael.hands.common.display_list): physical pixels on Windows and X11, points on macOS. */
export const DisplaySchema = z.object({
  id: z.number().int().min(1).max(16),
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  primary: z.boolean(),
});
export type HelperDisplay = z.infer<typeof DisplaySchema>;

/** The helper's displays from its `size` answer; one display of that size when it lists none. */
export function displaysOf(size: Record<string, unknown>): HelperDisplay[] {
  const listed = z.array(DisplaySchema).max(16).safeParse(size.displays);
  if (listed.success && listed.data.length > 0) return listed.data;
  const width = Number(size.width);
  const height = Number(size.height);
  return width > 0 && height > 0 ? [{ id: 1, x: 0, y: 0, width, height, primary: true }] : [];
}

/** The display a point is on, else the primary one. */
export function displayAt(displays: readonly HelperDisplay[], point: { x: number; y: number } | null): HelperDisplay | undefined {
  const on = point ? displays.find((d) => point.x >= d.x && point.x < d.x + d.width && point.y >= d.y && point.y < d.y + d.height) : undefined;
  return on ?? displays.find((d) => d.primary) ?? displays[0];
}

/** Who would get an action at a point, and who has the keyboard (ael.hands.common.Target). */
export interface HelperTarget {
  pid: number | null;
  app: string | null;
  name: string | null;
  title: string | null;
  element: Record<string, unknown> | null;
  focus: { pid: number | null; element: Record<string, unknown> | null };
  protected?: boolean;
}

const Element = z.looseObject({}).nullable();
export const HelperTargetSchema = z.looseObject({
  pid: z.number().int().nullable(),
  app: z.string().nullable(),
  name: z.string().nullable(),
  title: z.string().nullable(),
  element: Element,
  focus: z.looseObject({ pid: z.number().int().nullable(), element: Element }),
  protected: z.boolean().optional(),
});

export const HelloSchema = z.looseObject({
  backend: z.string(),
  accessibility: z.boolean(),
  accessibility_note: z.string().nullish(),
  permissions: z.record(z.string(), z.boolean()).nullish(),
  note: z.string().nullish(),
  /** Left out on Wayland until the person shares a window. */
  size: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  platform: z.string(),
  /** Wayland: the desktop's portal shares one window, after a `begin` the desktop asks the person about. */
  portal: z.boolean().optional(),
});
export type Hello = z.infer<typeof HelloSchema>;

/** An error the app sends the engine: ael.computer.APP_ERRORS names the codes. */
export interface JobError {
  code: string;
  message: string;
}

/** Codes the engine understands (ael.computer.APP_ERRORS); anything else from the helper becomes "failed". */
export const ERROR_CODES = new Set([
  'protected',
  'password',
  'denied',
  'outside',
  'changed',
  'off_screen',
  'no_session',
  'expired',
  'stopped',
  'permission',
  'unsupported',
  'bad_request',
  'failed',
  'gone',
]);

/**
 * The helper's check_scope (engine/src/ael/hands/common.py), for what the app does itself: it takes no
 * screenshot while a denied app, or one outside the run's grant, has the keyboard.
 */
export function checkScope(target: Pick<HelperTarget, 'app' | 'name' | 'title'>, scope: Scope): JobError | null {
  const names = [target.app, target.name].filter((v): v is string => !!v).map((v) => v.toLowerCase());
  const label = target.name || target.app || 'that window';
  for (const pattern of scope.deny_apps) {
    const p = pattern.toLowerCase();
    if (names.some((n) => n.includes(p))) return { code: 'denied', message: `${label} is on the deny list` };
  }
  for (const word of scope.deny_titles) {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![a-z0-9])${escaped}`, 'i').test(target.title ?? '')) {
      return { code: 'denied', message: `the window's title names "${word}", which is on the deny list` };
    }
  }
  const apps = scope.apps.map((a) => a.toLowerCase());
  if (!apps.includes('*') && !names.some((n) => apps.includes(n))) {
    return { code: 'outside', message: `${label} is outside this run's computer.control grant` };
  }
  return null;
}

/**
 * The size of the screenshot the vision model gets (ael.computer.image_size): the longest side at most
 * `longest`, both sides multiples of `grid` (28 for Qwen2.5-VL's pixel coordinates, else 1).
 */
export function imageSize(width: number, height: number, longest: number, grid: number): { width: number; height: number } {
  const scale = Math.min(1, longest / Math.max(width, height));
  const fit = (v: number): number => Math.max(grid, Math.round((v * scale) / grid) * grid);
  return { width: fit(width), height: fit(height) };
}
