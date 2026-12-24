// What the engine asks the app's computer use to do (engine/src/ael/computer.py, docs/decisions/0012),
// what the helper process answers (engine/src/ael/hands), and the scope check both sides share.
//
// Jobs come from GET /v1/computer/jobs; the app answers each with POST /v1/computer/jobs/{id}:
//   observe  the app with the keyboard, its accessibility tree (tree: true), and a screenshot the app keeps
//            (`shot`); with `image`, that screenshot scaled for the vision model too
//   target   who is at a point (x and y null: who has the keyboard)
//   act      one click, typing, key combination or scroll; the helper checks the target again first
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
]);
export type Action = z.infer<typeof ActionSchema>;

export const ComputerJobSchema = z.discriminatedUnion('op', [
  z.object({
    id: JobId,
    op: z.literal('observe'),
    run_id: RunId,
    scope: ScopeSchema,
    tree: z.boolean().optional(),
    image: z.object({ longest: z.number().int().min(64).max(4096), grid: z.number().int().min(1).max(64) }).nullish(),
  }),
  z.object({ id: JobId, op: z.literal('target'), run_id: RunId, scope: ScopeSchema, x: Coord.nullable(), y: Coord.nullable() }),
  z.object({ id: JobId, op: z.literal('act'), run_id: RunId, scope: ScopeSchema, action: ActionSchema, expect: ExpectSchema }),
  z.object({ id: JobId, op: z.literal('end'), run_id: RunId }),
]);
export type ComputerJob = z.infer<typeof ComputerJobSchema>;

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
  size: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
  platform: z.string(),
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
