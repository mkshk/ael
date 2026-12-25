// Updates of the app itself (docs/RELEASING.md; docs/decisions/0017): what Settings → Updates shows.
//
// - AEL asks GitHub Releases for the latest published version: when it starts and every 6 hours, unless
//   the person turns that off, and whenever they press Check now. Nothing else is sent anywhere.
// - When a newer version exists, AEL says so. Copies that can update themselves (the Windows installer,
//   the AppImage, and a macOS app signed with a Developer ID) download it on a click and install it
//   when AEL restarts. Every other copy points to the release page.
// - Models and modules update on their own screens, not here.
import { z } from 'zod';

/** auto: downloads and installs on request; notify: shows the release page; off: never checks. */
export const UpdateModeSchema = z.enum(['auto', 'notify', 'off']);
export type UpdateMode = z.infer<typeof UpdateModeSchema>;

/** Why this copy updates the way it does (main/updates/kind.ts). */
export const UpdateWhySchema = z.enum([
  'installer', // Windows, installed with the setup program
  'appimage', // Linux AppImage
  'signed-mac', // macOS app signed with a Developer ID and notarised
  'portable', // Windows portable zip
  'deb', // Linux .deb package: the package manager installs new versions
  'archive', // Linux .tar.gz
  'unsigned-mac', // macOS app without a Developer ID: macOS refuses to swap it by itself
  'development', // not a packaged build
]);
export type UpdateWhy = z.infer<typeof UpdateWhySchema>;

export const UpdateStateSchema = z.enum(['idle', 'checking', 'available', 'downloading', 'ready', 'error']);
export type UpdateState = z.infer<typeof UpdateStateSchema>;

/** A published release, as GitHub describes it. Its notes are plain text: the screen never renders them as HTML. */
export const ReleaseSchema = z
  .object({
    version: z.string().max(64),
    name: z.string().max(200),
    notes: z.string().max(4000),
    publishedAt: z.string().max(40).nullable(),
  })
  .strict();
export type Release = z.infer<typeof ReleaseSchema>;

export const UpdatesInfoSchema = z
  .object({
    /** This copy's version. */
    version: z.string(),
    mode: UpdateModeSchema,
    why: UpdateWhySchema,
    /** Checks when AEL starts and every 6 hours. */
    automatic: z.boolean(),
    state: UpdateStateSchema,
    /** When AEL last heard from GitHub (ISO 8601). */
    checkedAt: z.string().nullable(),
    /** The newer release, when there is one. */
    latest: ReleaseSchema.nullable(),
    /** Download progress, 0 to 100, while downloading. */
    progress: z.number().min(0).max(100).nullable(),
    error: z.string().max(500).nullable(),
  })
  .strict();
export type UpdatesInfo = z.infer<typeof UpdatesInfoSchema>;

/** How often AEL checks by itself, when automatic checks are on. */
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
