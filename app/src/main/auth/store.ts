// Where the sign-in session lives: settings/auth.json, each value encrypted with Electron's
// safeStorage (the key is in the OS keychain), in an owner-only file (plan M4a: "a storage
// adapter backed by safeStorage"). The same SecretStore keeps the PostgreSQL passwords
// (../setup/secrets.ts). On Linux without a keyring safeStorage has no protected key: the file
// is then only as private as its permissions, and Settings says so.
//
// auth-js keeps the session and the PKCE verifiers under its own keys; the app adds one record
// of its own, the account (who is signed in, and when the service last confirmed it), which
// decides the profile and the 30-day offline limit (D7).
import { z } from 'zod';
import type { SecretStore } from '../setup/secrets';

/** The storage auth-js reads and writes (its SupportedStorage). */
export interface SessionStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export const AccountSchema = z
  .object({
    userId: z.uuid(),
    email: z.string().max(254),
    signedInAt: z.iso.datetime(),
    lastVerifiedAt: z.iso.datetime(),
  })
  .strict();
export type Account = z.infer<typeof AccountSchema>;

const ACCOUNT = 'ael.account';
const SESSION_PREFIX = 'session.';

export class AuthStore {
  constructor(private readonly secrets: SecretStore) {}

  /** True when the values are encrypted with a key the OS keychain holds. */
  get protected(): boolean {
    return this.secrets.protected;
  }

  readonly session: SessionStorage = {
    getItem: async (key) => this.secrets.get(SESSION_PREFIX + key),
    setItem: async (key, value) => this.secrets.set(SESSION_PREFIX + key, value),
    removeItem: async (key) => this.secrets.delete(SESSION_PREFIX + key),
  };

  account(): Account | null {
    let raw: string | null;
    try {
      raw = this.secrets.get(ACCOUNT);
    } catch {
      return null;
    }
    if (raw === null) return null;
    try {
      return AccountSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  setAccount(account: Account): void {
    this.secrets.set(ACCOUNT, JSON.stringify(AccountSchema.parse(account)));
  }

  /** Forgets the account, the session and any pending sign-in. */
  clear(): void {
    for (const name of this.secrets.names()) {
      if (name === ACCOUNT || name.startsWith(SESSION_PREFIX)) this.secrets.delete(name);
    }
  }
}
