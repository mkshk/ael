// Theia's key store (extension secrets, `context.secrets` in VS Code extensions), kept by the
// desktop app's main process. Theia's own implementation loads keytar, a native module whose
// install script downloads a binary; the app already encrypts secrets with the operating
// system's keychain through Electron's safeStorage, per profile, so the editor uses that.
import { inject, injectable } from '@theia/core/shared/inversify';
import type { KeyStoreService } from '@theia/core/lib/common/key-store';
import { HostLink } from './host-link.js';

const MAX = 64 * 1024;

function check(name: string, value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX) throw new Error(`${name} must be a non-empty string`);
}

@injectable()
export class AelKeyStoreService implements KeyStoreService {
  @inject(HostLink) protected readonly link!: HostLink;

  async setPassword(service: string, account: string, password: string): Promise<void> {
    check('service', service);
    check('account', account);
    check('password', password);
    await this.link.secrets({ op: 'set', service, account, password });
  }

  async getPassword(service: string, account: string): Promise<string | undefined> {
    const value = await this.link.secrets({ op: 'get', service, account });
    return typeof value === 'string' ? value : undefined;
  }

  async deletePassword(service: string, account: string): Promise<boolean> {
    return (await this.link.secrets({ op: 'delete', service, account })) === true;
  }

  async findPassword(service: string): Promise<string | undefined> {
    const value = await this.link.secrets({ op: 'find', service });
    return typeof value === 'string' ? value : undefined;
  }

  async findCredentials(service: string): Promise<Array<{ account: string; password: string }>> {
    const value = await this.link.secrets({ op: 'credentials', service });
    if (!Array.isArray(value)) return [];
    return value.filter(
      (c): c is { account: string; password: string } =>
        !!c && typeof c === 'object' && typeof (c as { account?: unknown }).account === 'string' && typeof (c as { password?: unknown }).password === 'string',
    );
  }

  async keys(service: string): Promise<string[]> {
    const value = await this.link.secrets({ op: 'keys', service });
    return Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string') : [];
  }
}
