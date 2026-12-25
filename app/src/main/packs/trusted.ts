// The pack publishers the person trusts (docs/decisions/0015, item 4): minisign public keys with the name
// the person gave each, in one JSON file in the app's settings folder. Only the main process reads it;
// adding or removing a key follows a click in the app (main/packs/manager.ts).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { TrustedKeySchema, type TrustedKey } from '../../shared/packs';
import { writePrivate } from '../setup/fs-util';
import { parsePublicKey, type PublicKey } from './minisign';

const FileSchema = z.object({ keys: z.array(TrustedKeySchema).max(200) }).strict();
const MAX_KEYS = 200;

export class TrustedKeys {
  constructor(private readonly file: string) {}

  list(): TrustedKey[] {
    try {
      const parsed = FileSchema.safeParse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      return parsed.success ? parsed.data.keys : [];
    } catch {
      return [];
    }
  }

  /** The trusted key with this id, parsed; null when there is none (or it no longer parses). */
  find(keyId: string): { key: PublicKey; name: string } | null {
    const entry = this.list().find((k) => k.keyId === keyId);
    if (!entry) return null;
    try {
      const key = parsePublicKey(entry.publicKey);
      return key.keyId === keyId ? { key, name: entry.name } : null;
    } catch {
      return null;
    }
  }

  add(key: PublicKey, name: string, now = new Date()): TrustedKey[] {
    const keys = this.list().filter((k) => k.keyId !== key.keyId);
    if (keys.length >= MAX_KEYS) throw new Error(`AEL keeps at most ${MAX_KEYS} publisher keys: remove one first.`);
    keys.push({ keyId: key.keyId, name: name.trim().slice(0, 100), publicKey: key.text, added: now.toISOString() });
    this.write(keys);
    return keys;
  }

  remove(keyId: string): TrustedKey[] {
    const keys = this.list().filter((k) => k.keyId !== keyId);
    this.write(keys);
    return keys;
  }

  private write(keys: TrustedKey[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writePrivate(this.file, JSON.stringify({ keys }, null, 2) + '\n');
  }
}
