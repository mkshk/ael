// Connectors: the online services AEL works with through their APIs (engine `[connectors.<account>]` and
// `connector.<service>` grants; docs/decisions/0026-m17-connectors.md). What Settings → Connectors shows and sends.
// A secret field's value, a sign-in's tokens and a developer app's secret never cross to the renderer: only
// whether each is saved.
import { z } from 'zod';

/** The engine's account names (engine/src/ael/connectors/accounts.py, ACCOUNT). */
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const AccountNameSchema = z.string().regex(ACCOUNT_NAME);
export const SERVICE_NAME = /^[a-z][a-z0-9_]{1,31}$/;

/**
 * The loopback address a service sends the browser back to after a sign-in (RFC 8252, 7.3). Fixed, because most
 * services compare it exactly with the one registered for the person's developer app.
 */
export const CONNECTOR_REDIRECT_PORT = 47817;
export const CONNECTOR_REDIRECT_PATH = '/connectors/callback';
export const CONNECTOR_REDIRECT = `http://127.0.0.1:${CONNECTOR_REDIRECT_PORT}${CONNECTOR_REDIRECT_PATH}`;

/**
 * Developer apps AEL itself registers with a service, by service (decision 0026, item 2: later, by the owner). A
 * service listed here signs in without the person registering an app of their own. Empty for now.
 */
export const AEL_APPS: Readonly<Record<string, { clientId: string }>> = {};

/** Fields the sign-in fills in (the Xero organisation, the QuickBooks company): the form does not ask for them. */
export const FROM_SIGN_IN: Readonly<Record<string, readonly string[]>> = { xero: ['tenant_id'], quickbooks: ['realm_id'] };

export const ConnectorPageSchema = z.enum(['docs', 'register']);
export type ConnectorPage = z.infer<typeof ConnectorPageSchema>;

export const ConnectorFieldSchema = z.looseObject({
  name: z.string(),
  label: z.string(),
  secret: z.boolean().optional(),
  pattern: z.string().optional(),
  help: z.string().optional(),
  example: z.string().optional(),
  optional: z.boolean().optional(),
  choices: z.array(z.tuple([z.string(), z.string()])).optional(),
  default: z.string().optional(),
});
export type ConnectorField = z.infer<typeof ConnectorFieldSchema>;

export const ConnectorOAuthSchema = z.looseObject({
  authorize: z.string(),
  token: z.string(),
  scopes: z.array(z.string()).default([]),
  pkce: z.boolean().default(true),
  /** Whether the service's token endpoint asks for the developer app's secret. */
  client_secret: z.boolean().default(false),
  /** Where the person registers a developer app. */
  register: z.string().optional(),
  authorize_params: z.record(z.string(), z.string()).optional(),
});
export type ConnectorOAuth = z.infer<typeof ConnectorOAuthSchema>;

export const ConnectorServiceSchema = z.looseObject({
  service: z.string(),
  title: z.string(),
  domain: z.string(),
  summary: z.string(),
  docs: z.string(),
  auth: z.string(),
  fields: z.array(ConnectorFieldSchema),
  oauth: ConnectorOAuthSchema.nullable(),
  operations: z.number(),
  effects: z.record(z.string(), z.number()),
  check: z.string().nullish(),
});
export type ConnectorService = z.infer<typeof ConnectorServiceSchema>;

export const ConnectorAccountSchema = z
  .object({
    name: AccountNameSchema,
    service: z.string(),
    label: z.string(),
    settings: z.record(z.string(), z.string()),
    /** Whether each secret field has a value in the running engine. */
    secrets: z.record(z.string(), z.boolean()),
    /** Fields still without a value (an OAuth sign-in is not one of them). */
    missing: z.array(z.string()),
    oauth: z.boolean(),
    /** Whether the policy grants tasks this account (its name is in the connector.<service> grant). */
    granted: z.boolean(),
    /** OAuth: whether AEL holds a sign-in, and whether the person's developer app is saved. */
    signedIn: z.boolean(),
    client: z.boolean(),
  })
  .strict();
export type ConnectorAccount = z.infer<typeof ConnectorAccountSchema>;

export const ConnectorsInfoSchema = z
  .object({
    services: z.array(ConnectorServiceSchema),
    accounts: z.array(ConnectorAccountSchema),
    /** The address to register as the redirect of a developer app. */
    redirect: z.string(),
    /** Whether the key store is encrypted with the OS keychain (else a file only the user can read). */
    keysProtected: z.boolean(),
    /** The account whose sign-in is waiting for the browser, if one is. */
    signingIn: z.string().nullable(),
    /** The engine is too old for connectors, or the policy has a problem to fix first. */
    problem: z.string().nullable(),
  })
  .strict();
export type ConnectorsInfo = z.infer<typeof ConnectorsInfoSchema>;

export const ConnectorSaveSchema = z
  .object({
    name: AccountNameSchema,
    service: z.string().regex(SERVICE_NAME),
    label: z.string().max(60).regex(/^[^\r\n]*$/).optional(),
    /** The fields that are not secret, as the policy keeps them. */
    settings: z.record(z.string().max(40), z.string().max(500)).default({}),
    /** Secret fields; one left out keeps the saved value. */
    secrets: z.record(z.string().max(40), z.string().min(1).max(8192)).default({}),
    /** OAuth: the person's own developer app (its secret is kept like a field's). */
    client: z
      .object({ clientId: z.string().min(4).max(500).regex(/^[^\s]+$/), clientSecret: z.string().min(1).max(2000).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type ConnectorSave = z.infer<typeof ConnectorSaveSchema>;

export const ConnectorTestSchema = z
  .object({
    account: z.string(),
    ok: z.boolean(),
    operation: z.string().nullish(),
    error: z.object({ type: z.string(), message: z.string() }).nullish(),
  })
  .strict();
export type ConnectorTest = z.infer<typeof ConnectorTestSchema>;
