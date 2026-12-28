// AEL's browser (docs/decisions/0024): what Settings → Browser and a run window's bar read from the main process.
import { z } from 'zod';

export const BrowserChoiceSchema = z.enum(['ael', 'chrome', 'edge']);
export type BrowserChoice = z.infer<typeof BrowserChoiceSchema>;

export const SignedInSiteSchema = z.object({ host: z.string(), cookies: z.number().int().nonnegative() }).strict();
export type SignedInSite = z.infer<typeof SignedInSiteSchema>;

export const BrowsingInfoSchema = z
  .object({
    /** The browser new task windows open in. */
    browser: BrowserChoiceSchema,
    /** Chrome and Edge as installed here. */
    available: z.array(z.object({ id: z.enum(['chrome', 'edge']), name: z.string() }).strict()),
    /** The sites AEL's browser profile keeps cookies for (sign-ins among them). */
    sites: z.array(SignedInSiteSchema),
    /** AEL's own profiles of Chrome and Edge that exist here, and whether a task's window uses one now. */
    profiles: z.array(z.object({ id: z.enum(['chrome', 'edge']), name: z.string(), inUse: z.boolean() }).strict()),
    /** The tasks' windows open now. */
    windows: z.array(z.object({ runId: z.string(), label: z.string(), mode: z.enum(['agent', 'person']) }).strict()),
  })
  .strict();
export type BrowsingInfo = z.infer<typeof BrowsingInfoSchema>;

export const BarStateSchema = z
  .object({
    runId: z.string(),
    label: z.string(),
    mode: z.enum(['agent', 'person']),
    reason: z.string().nullable(),
    handoff: z.boolean(),
    status: z.string(),
    url: z.string(),
    title: z.string(),
    tabs: z.array(z.object({ id: z.string(), title: z.string(), url: z.string(), active: z.boolean() }).strict()),
    browser: z.string(),
  })
  .strict();
export type BarState = z.infer<typeof BarStateSchema>;

export const BarActionSchema = z.union([
  z.object({ go: z.string().min(1).max(2000) }).strict(),
  z.object({ back: z.literal(true) }).strict(),
  z.object({ reload: z.literal(true) }).strict(),
  z.object({ tab: z.string().regex(/^t\d{1,4}$/) }).strict(),
]);
export type BarAction = z.infer<typeof BarActionSchema>;

export const HandBackSchema = z.object({ note: z.string().max(2000).nullable() }).strict();
