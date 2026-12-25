// Settings → LinkedIn (docs/decisions/0015, item 3): what the renderer sees. The access token never
// crosses to the renderer: only whether there is one, whose it is and when it runs out.
import { z } from 'zod';

export const LinkedInInfoSchema = z
  .object({
    /** The LinkedIn app's client ID (not a secret), or null until one is entered. */
    clientId: z.string().nullable(),
    signedIn: z.boolean(),
    /** The member's name, from OpenID Connect's userinfo. */
    name: z.string().nullable(),
    /** When the sign-in runs out (LinkedIn's tokens last 60 days). */
    expiresAt: z.string().nullable(),
    expired: z.boolean(),
  })
  .strict();
export type LinkedInInfo = z.infer<typeof LinkedInInfoSchema>;

export const LinkedInClientIdSchema = z.string().trim().max(100).nullable();
