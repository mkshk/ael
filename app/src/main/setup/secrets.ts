// Secrets the app generates for its own services: the PostgreSQL passwords (plan section 5.3).
// They are encrypted with Electron's safeStorage, which keeps its key in the OS keychain
// (Keychain on macOS, DPAPI on Windows, the Secret Service or KWallet on Linux), and written to
// an owner-only file. Where Linux has no keyring, safeStorage falls back to a fixed key
// ("basic_text"): the file is then only as private as its permissions, and the app says so.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writePrivate } from './fs-util';

export interface Cipher {
  /** False if the OS offers no protected storage (the value is then kept in plain text). */
  protected(): boolean;
  available(): boolean;
  encrypt(value: string): Buffer;
  decrypt(data: Buffer): string;
}

const FileSchema = z
  .object({
    version: z.literal(1),
    values: z.record(z.string(), z.object({ encrypted: z.boolean(), data: z.string() }).strict()),
  })
  .strict();

export class SecretStore {
  /**
   * `observe` sees every value read or saved, so the app can mask it in its logs from then on
   * (src/main/log.ts, secretParts).
   */
  constructor(
    private readonly file: string,
    private readonly cipher: Cipher,
    private readonly observe: (value: string) => void = () => {},
  ) {}

  get protected(): boolean {
    return this.cipher.available() && this.cipher.protected();
  }

  private read(): z.infer<typeof FileSchema> {
    try {
      return FileSchema.parse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, values: {} };
      throw new Error(`the secrets file ${this.file} is damaged; Reset in Settings starts over`);
    }
  }

  get(name: string): string | null {
    const entry = this.read().values[name];
    if (!entry) return null;
    const data = Buffer.from(entry.data, 'base64');
    const value = entry.encrypted ? this.cipher.decrypt(data) : data.toString('utf8');
    this.observe(value);
    return value;
  }

  set(name: string, value: string): void {
    this.observe(value);
    const file = this.read();
    const encrypted = this.cipher.available();
    const data = encrypted ? this.cipher.encrypt(value) : Buffer.from(value, 'utf8');
    file.values[name] = { encrypted, data: data.toString('base64') };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivate(this.file, JSON.stringify(file, null, 2) + '\n');
  }

  delete(name: string): void {
    const file = this.read();
    if (!(name in file.values)) return;
    delete file.values[name];
    writePrivate(this.file, JSON.stringify(file, null, 2) + '\n');
  }

  names(): string[] {
    return Object.keys(this.read().values);
  }

  /** The secret, created with `make` the first time. */
  getOrCreate(name: string, make: () => string = newPassword): string {
    const existing = this.get(name);
    if (existing !== null) return existing;
    const value = make();
    this.set(name, value);
    return value;
  }
}

/** 32 random bytes as URL-safe text: safe inside a connection URL and an SQL literal. */
export function newPassword(): string {
  return randomBytes(32).toString('base64url');
}

/** The Cipher backed by Electron's safeStorage. */
export function safeStorageCipher(storage: {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(data: Buffer): string;
  getSelectedStorageBackend?: () => string;
}, platform: NodeJS.Platform): Cipher {
  return {
    available: () => storage.isEncryptionAvailable(),
    protected: () => platform !== 'linux' || (storage.getSelectedStorageBackend?.() ?? 'basic_text') !== 'basic_text',
    encrypt: (value) => storage.encryptString(value),
    decrypt: (data) => storage.decryptString(data),
  };
}
