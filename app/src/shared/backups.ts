// Backups of the signed-in profile (docs/backups.md; docs/decisions/0018): what Settings → Backups shows.
//
// - One archive format (.aelbackup) for the daily backups AEL keeps in the profile's backups folder
//   (the newest 7), for Export to any folder, and for Restore. The engine writes and reads it
//   (`ael profile backup|restore`), whatever the run store: SQLite or the app's PostgreSQL.
// - An archive holds the profile's workflows, saved tools, packs and their grants, runs, tables,
//   memory, policy and settings. It holds no secrets: API keys, passwords and sign-in tokens stay in
//   the system keychain, and are entered again after a restore on another computer. No models either.
// - Restoring needs a click, makes a backup of the current state first, and stops the engine while
//   it swaps the profile.
import { z } from 'zod';

export const BACKUP_KEEP = 7;

/** A file in the backups folder: AEL-<date>-<time>-<kind>.aelbackup. */
export const BackupFileNameSchema = z.string().regex(/^AEL-\d{4}-\d{2}-\d{2}-\d{6}-[a-z-]{1,32}\.aelbackup$/);

export const BackupEntrySchema = z
  .object({
    name: BackupFileNameSchema,
    /** daily, manual or before-restore */
    kind: z.string().max(32),
    createdAt: z.string().max(40),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type BackupEntry = z.infer<typeof BackupEntrySchema>;

export const BackupBusySchema = z.enum(['backup', 'export', 'restore']);
export type BackupBusy = z.infer<typeof BackupBusySchema>;

export const BackupsInfoSchema = z
  .object({
    /** False without a signed-in profile, or without the engine's program. */
    available: z.boolean(),
    reason: z.string().max(300).nullable(),
    keep: z.number().int().positive(),
    backups: z.array(BackupEntrySchema).max(500),
    /** The newest daily backup (ISO 8601), and when the next one is due. */
    lastAutomatic: z.string().max(40).nullable(),
    nextAutomatic: z.string().max(40).nullable(),
    busy: BackupBusySchema.nullable(),
    /** What a restore is doing, as the engine says it. */
    step: z.string().max(200).nullable(),
    error: z.string().max(1000).nullable(),
    /** The last restore in this session: when, and from which backup. */
    restored: z.object({ at: z.string().max(40), from: z.string().max(300) }).strict().nullable(),
  })
  .strict();
export type BackupsInfo = z.infer<typeof BackupsInfoSchema>;

/** Names a backup to restore: one in the list, or a file the person chose in a dialog. */
export const BackupRefSchema = z.string().regex(/^(list:AEL-[A-Za-z0-9-]{1,80}\.aelbackup|file:[a-f0-9]{16})$/);
export type BackupRef = z.infer<typeof BackupRefSchema>;

/** What an archive holds, as checked before a restore. */
export const BackupSummarySchema = z
  .object({
    ref: BackupRefSchema,
    /** The file's name, for the confirmation. */
    label: z.string().max(300),
    created: z.string().max(40),
    aelVersion: z.string().max(40),
    /** The run store it came from. */
    store: z.enum(['sqlite', 'postgres']),
    runs: z.number().int().nonnegative(),
    memoryItems: z.number().int().nonnegative(),
    size: z.number().int().nonnegative(),
    /** Files the backup left out (symlinks, files named like a secret store). */
    skipped: z.number().int().nonnegative(),
    /** False when the backup was made from another account's profile. */
    sameProfile: z.boolean(),
  })
  .strict();
export type BackupSummary = z.infer<typeof BackupSummarySchema>;

export const BackupExportSchema = z.object({ file: z.string().max(4096), size: z.number().int().nonnegative() }).strict();
export type BackupExport = z.infer<typeof BackupExportSchema>;
