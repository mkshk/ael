// Mail, calendars, contacts and notes in the person's own accounts (engine `mail.*`, `calendar.*`,
// `contacts.search`, `notes.*`; docs/decisions/0013-personal-data.md): what Settings → Accounts and
// Settings → Email show and send. A password, a refresh token or an OAuth client secret never
// crosses to the renderer: only whether one is saved.
import { z } from 'zod';

export const AccountKindSchema = z.enum(['imap', 'caldav', 'carddav', 'google', 'microsoft', 'local']);
export type AccountKind = z.infer<typeof AccountKindSchema>;

/** `organize`: Gmail's permission to change mail (labels, moving), for mail.label and mail.move (decision 0015, item 10). */
export const ServiceSchema = z.enum(['mail', 'organize', 'calendar', 'contacts', 'notes']);
export type Service = z.infer<typeof ServiceSchema>;

/** The engine's account names (engine/src/ael/personal/accounts.py, NAME). */
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const AccountNameSchema = z.string().regex(ACCOUNT_NAME);

/** The services each kind can have (the engine's KINDS). */
export const KIND_SERVICES: Record<AccountKind, Service[]> = {
  imap: ['mail'],
  caldav: ['calendar'],
  carddav: ['contacts'],
  google: ['mail', 'organize', 'calendar', 'contacts'],
  microsoft: ['mail', 'calendar', 'contacts'],
  local: ['calendar', 'contacts', 'notes'],
};

/** The grants Settings writes for a service: reading, and the changes a workflow may make. */
export const GrantSchema = z.enum([
  'mail.read',
  'mail.draft',
  'mail.send',
  'mail.organize',
  'calendar.read',
  'calendar.write',
  'contacts.read',
  'notes.read',
  'notes.write',
]);
export type Grant = z.infer<typeof GrantSchema>;

export const SERVICE_GRANTS: Record<Service, Grant[]> = {
  mail: ['mail.read', 'mail.draft', 'mail.send'],
  organize: ['mail.organize'],
  calendar: ['calendar.read', 'calendar.write'],
  contacts: ['contacts.read'],
  notes: ['notes.read', 'notes.write'],
};

export const AccountSummarySchema = z
  .object({
    name: AccountNameSchema,
    kind: AccountKindSchema,
    services: z.array(ServiceSchema),
    address: z.string().nullable(),
    /** What it connects to: the IMAP host, the DAV address, or the folders of a local account. */
    where: z.string(),
    /** imap, caldav, carddav: whether its password is saved. */
    hasPassword: z.boolean(),
    /** google, microsoft: whether the app holds a sign-in (a refresh token) for it. */
    signedIn: z.boolean(),
    /** google, microsoft: the OAuth client ID saved for it (not secret), or null. */
    clientId: z.string().nullable(),
    /** The grants that name this account (or "*"). */
    grants: z.array(GrantSchema),
    /** Fields as the policy has them, for editing. */
    settings: z.record(z.string(), z.union([z.string(), z.number(), z.array(z.string())])),
  })
  .strict();
export type AccountSummary = z.infer<typeof AccountSummarySchema>;

export const SuppressedSchema = z
  .object({ address: z.string(), since: z.string().nullable(), reason: z.string().nullable(), by: z.string().nullable() })
  .strict();
export type Suppressed = z.infer<typeof SuppressedSchema>;

export const MailSettingsSchema = z
  .object({
    dailyLimit: z.number().int().min(1).max(2000),
    postalAddress: z.string().nullable(),
  })
  .strict();
export type MailSettings = z.infer<typeof MailSettingsSchema>;
/** What the page may send: the same, with a bound on the address (Settings' field takes 300 characters). */
export const MailSettingsInputSchema = MailSettingsSchema.extend({ postalAddress: z.string().max(1000).nullable() }).strict();

export const AccountsInfoSchema = z
  .object({
    /** False where the OS offers no protected storage: a saved secret is then only as private as its file. */
    keysProtected: z.boolean(),
    accounts: z.array(AccountSummarySchema),
    mail: MailSettingsSchema,
    suppressed: z.array(SuppressedSchema),
    sentToday: z.record(z.string(), z.number()),
    /** Set when the policy or the engine cannot be read. */
    problem: z.string().optional(),
  })
  .strict();
export type AccountsInfo = z.infer<typeof AccountsInfoSchema>;

const address = z.string().trim().max(254).pipe(z.email());
const host = z.string().trim().min(1).max(253).regex(/^[A-Za-z0-9.-]+$|^\[[0-9a-fA-F:.]+\]$/);
const port = z.number().int().min(1).max(65535);
const short = z.string().trim().min(1).max(200);
const secret = z.string().min(1).max(4096);
const path = z.string().trim().min(1).max(4096);
const grants = z.array(GrantSchema).max(8);

/** Adding an account, or changing one (a password left out keeps the saved one). */
export const AccountSaveSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('imap'),
      name: AccountNameSchema,
      address,
      displayName: short.optional(),
      username: short.optional(),
      imapHost: host,
      imapPort: port.optional(),
      smtpHost: host.optional(),
      smtpPort: port.optional(),
      password: secret.optional(),
      grants,
    })
    .strict(),
  z.object({ kind: z.literal('caldav'), name: AccountNameSchema, url: z.string().trim().max(2048).pipe(z.url({ protocol: /^https?$/ })), username: short, password: secret.optional(), grants }).strict(),
  z.object({ kind: z.literal('carddav'), name: AccountNameSchema, url: z.string().trim().max(2048).pipe(z.url({ protocol: /^https?$/ })), username: short, password: secret.optional(), grants }).strict(),
  z
    .object({
      kind: z.literal('local'),
      name: AccountNameSchema,
      calendar: path.optional(),
      contacts: path.optional(),
      notes: path.optional(),
      grants,
    })
    .strict(),
  z
    .object({
      kind: z.literal('google'),
      name: AccountNameSchema,
      address,
      services: z.array(ServiceSchema).min(1).max(4),
      clientId: z.string().trim().min(8).max(300),
      /** Google's desktop clients have a "secret" that is not confidential; the token endpoint asks for it. */
      clientSecret: secret.optional(),
      grants,
    })
    .strict(),
  z
    .object({
      kind: z.literal('microsoft'),
      name: AccountNameSchema,
      address,
      services: z.array(ServiceSchema).min(1).max(3),
      clientId: z.string().trim().min(8).max(300),
      grants,
    })
    .strict(),
]);
export type AccountSave = z.infer<typeof AccountSaveSchema>;

export const FolderChoiceSchema = z.enum(['calendar', 'contacts', 'notes']);
export type FolderChoice = z.infer<typeof FolderChoiceSchema>;

export const KIND_LABELS: Record<AccountKind, string> = {
  imap: 'Email (IMAP and SMTP)',
  caldav: 'Calendar (CalDAV)',
  carddav: 'Contacts (CardDAV)',
  google: 'Google',
  microsoft: 'Microsoft 365 or Outlook.com',
  local: 'Files on this computer',
};
