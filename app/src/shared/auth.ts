// Sign-in (plan M4a; docs/desktop-app.md, "Accounts"; docs/decisions/0007): what the renderer
// sees of the account. No token ever crosses into the renderer: the session stays in the main
// process.
import { z } from 'zod';

export const authStates = ['unconfigured', 'signed-out', 'sending', 'waiting', 'verifying', 'signed-in'] as const;
export const AuthStateSchema = z.enum(authStates);
export type AuthState = z.infer<typeof AuthStateSchema>;

/** Why the person is signed out, when it was not their own choice to start fresh. */
export const signOutReasons = ['signed-out', 'expired', 'revoked', 'deleted'] as const;
export const SignOutReasonSchema = z.enum(signOutReasons);
export type SignOutReason = z.infer<typeof SignOutReasonSchema>;

export const connections = ['online', 'offline', 'checking'] as const;

export const EmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
/** The code in the sign-in email: 6 digits by default, up to 10 if the project says so. */
export const OtpCodeSchema = z.string().trim().regex(/^[0-9]{6,10}$/);

export const AuthViewSchema = z
  .object({
    /** False when this build has no sign-in (no Supabase project): the app runs on profile "default". */
    configured: z.boolean(),
    state: AuthStateSchema,
    reason: SignOutReasonSchema.nullable(),
    /** The account on this computer: while signed in, and after the 30-day offline limit ran out. */
    account: z
      .object({
        email: z.string(),
        userId: z.string(),
        /** When the sign-in service last confirmed the session (ISO 8601). */
        lastVerifiedAt: z.string(),
        /** Offline use ends here unless the service confirms the session again (ISO 8601). */
        graceEndsAt: z.string(),
        connection: z.enum(connections),
      })
      .strict()
      .nullable(),
    /** A sign-in link is on its way. */
    pending: z
      .object({
        email: z.string(),
        sentAt: z.string(),
        /** A new email can be sent from here on (ISO 8601). */
        resendAt: z.string(),
      })
      .strict()
      .nullable(),
    error: z.object({ code: z.string(), message: z.string() }).strict().nullable(),
    /** True when the session is encrypted with a key the OS keychain holds. */
    keychain: z.boolean(),
    /** The website, for the privacy policy and terms; null when this build has none. */
    site: z.string().nullable(),
  })
  .strict();
export type AuthView = z.infer<typeof AuthViewSchema>;

export const sitePages = ['privacy', 'terms', 'docs'] as const;
export const SitePageSchema = z.enum(sitePages);
export type SitePage = z.infer<typeof SitePageSchema>;
