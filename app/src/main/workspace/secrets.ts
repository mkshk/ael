// The Workspace editor's key store (VS Code extensions' `context.secrets`), kept per profile in
// its own encrypted file: the editor never sees the app's other secrets, and the app's secrets
// never reach the editor. Answers the editor server's `ael:secrets` requests (./protocol.ts).
import type { SecretStore } from '../setup/secrets';
import type { SecretsOp } from './protocol';

/** Enough for extensions' tokens; a full store refuses new entries instead of growing. */
export const MAX_SECRETS = 500;

const keyOf = (service: string, account: string): string => JSON.stringify([service, account]);

function parseKey(name: string): [string, string] | null {
  try {
    const value: unknown = JSON.parse(name);
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string') return [value[0], value[1]];
  } catch {
    // Not one of ours.
  }
  return null;
}

export class EditorSecrets {
  constructor(private readonly store: SecretStore) {}

  private accounts(service: string): string[] {
    const accounts: string[] = [];
    for (const name of this.store.names()) {
      const key = parseKey(name);
      if (key && key[0] === service) accounts.push(key[1]);
    }
    return accounts;
  }

  /** The answer for the editor's key store: a string, a boolean, a list, or null. */
  handle(op: SecretsOp): unknown {
    switch (op.op) {
      case 'set': {
        const key = keyOf(op.service, op.account);
        if (this.store.get(key) === null && this.store.names().length >= MAX_SECRETS) {
          throw new Error(`the editor's key store is full (${MAX_SECRETS} entries)`);
        }
        this.store.set(key, op.password);
        return null;
      }
      case 'get':
        return this.store.get(keyOf(op.service, op.account));
      case 'delete': {
        const key = keyOf(op.service, op.account);
        const existed = this.store.get(key) !== null;
        this.store.delete(key);
        return existed;
      }
      case 'find': {
        const [first] = this.accounts(op.service);
        return first === undefined ? null : this.store.get(keyOf(op.service, first));
      }
      case 'credentials':
        return this.accounts(op.service).map((account) => ({ account, password: this.store.get(keyOf(op.service, account)) ?? '' }));
      case 'keys':
        return this.accounts(op.service);
    }
  }
}
