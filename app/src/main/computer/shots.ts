// Screenshots computer use takes (docs/decisions/0012). They stay on this computer: each observe saves one
// in the data folder (computer/shots/<id>.jpg, with <id>.json saying its size and the screen's), so an
// approval card can show the person the part of the screen an action targets. Only the scaled copy for the
// vision model leaves the app, and only to the engine, which sends it to a local Ollama model. Shots older
// than the retention (7 days unless Settings says otherwise) are deleted at start and once a day.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** One screenshot, as the app captured it. */
export interface Frame {
  width: number;
  height: number;
  /** The frame as JPEG, scaled to width × height when they differ from the frame's. */
  jpeg(width: number, height: number, quality: number): Buffer;
}

/** A saved shot, decoded again (Electron's nativeImage in the app). */
export interface StoredImage {
  width: number;
  height: number;
  crop(rect: { x: number; y: number; width: number; height: number }): StoredImage;
  resize(width: number, height: number): StoredImage;
  toJPEG(quality: number): Buffer;
}

export interface ShotMeta {
  width: number;
  height: number;
  /** The display the shot shows, in the helper's coordinates, which an action's box uses (x and y: its top left, 0 when left out). */
  screen: { width: number; height: number; x?: number; y?: number };
  runId: string;
  at: string;
}

const ID = /^[0-9a-f]{24}$/;
export const RETENTION_DAYS = [1, 7, 30] as const;
const MAX_CROP_WIDTH = 720;

/**
 * The part of a shot (in its own pixels) that shows `box` (in screen coordinates), with some room around
 * it so the person sees where it is, inside the shot.
 */
export function cropRect(meta: Pick<ShotMeta, 'width' | 'height' | 'screen'>, box: readonly number[]): { x: number; y: number; width: number; height: number } {
  const sx = meta.width / meta.screen.width;
  const sy = meta.height / meta.screen.height;
  const [gx = 0, gy = 0, bw = 0, bh = 0] = box;
  const bx = gx - (meta.screen.x ?? 0);
  const by = gy - (meta.screen.y ?? 0);
  const padX = Math.max(120, bw * 0.75);
  const padY = Math.max(80, bh * 0.75);
  const x0 = Math.max(0, Math.floor((bx - padX) * sx));
  const y0 = Math.max(0, Math.floor((by - padY) * sy));
  const x1 = Math.min(meta.width, Math.ceil((bx + bw + padX) * sx));
  const y1 = Math.min(meta.height, Math.ceil((by + bh + padY) * sy));
  return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

export class ShotStore {
  constructor(
    private readonly dir: string,
    private readonly decode: (file: string) => StoredImage | null,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Saves a frame; its id. */
  save(frame: Frame, screen: { width: number; height: number; x?: number; y?: number }, runId: string): string {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const id = randomBytes(12).toString('hex');
    const meta: ShotMeta = { width: frame.width, height: frame.height, screen: { width: screen.width, height: screen.height, x: screen.x ?? 0, y: screen.y ?? 0 }, runId, at: new Date(this.now()).toISOString() };
    fs.writeFileSync(path.join(this.dir, `${id}.jpg`), frame.jpeg(frame.width, frame.height, 80), { mode: 0o600 });
    fs.writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
    return id;
  }

  meta(id: string): ShotMeta | null {
    if (!ID.test(id)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.json`), 'utf8')) as ShotMeta;
      if (!(meta.width > 0 && meta.height > 0 && meta.screen?.width > 0 && meta.screen?.height > 0)) return null;
      return meta;
    } catch {
      return null;
    }
  }

  /** The part of shot `id` around `box`, as a JPEG data URL for the approval card; null if it is gone. */
  crop(id: string, box: readonly number[]): { url: string; width: number; height: number; mark: { x: number; y: number; width: number; height: number } } | null {
    const meta = this.meta(id);
    if (!meta || box.length !== 4 || !box.every((v) => Number.isFinite(v))) return null;
    const image = this.decode(path.join(this.dir, `${id}.jpg`));
    if (!image) return null;
    const rect = cropRect(meta, box);
    let part = image.crop(rect);
    let scale = 1;
    if (part.width > MAX_CROP_WIDTH) {
      scale = MAX_CROP_WIDTH / part.width;
      part = part.resize(MAX_CROP_WIDTH, Math.max(1, Math.round(part.height * scale)));
    }
    const sx = (meta.width / meta.screen.width) * scale;
    const sy = (meta.height / meta.screen.height) * scale;
    const left = (box[0] as number) - (meta.screen.x ?? 0);
    const top = (box[1] as number) - (meta.screen.y ?? 0);
    const mark = {
      x: Math.round(((left * meta.width) / meta.screen.width) * scale - rect.x * scale),
      y: Math.round(((top * meta.height) / meta.screen.height) * scale - rect.y * scale),
      width: Math.max(2, Math.round((box[2] as number) * sx)),
      height: Math.max(2, Math.round((box[3] as number) * sy)),
    };
    return { url: `data:image/jpeg;base64,${part.toJPEG(80).toString('base64')}`, width: part.width, height: part.height, mark };
  }

  /** Deletes shots older than `days`; how many. */
  cleanup(days: number): number {
    return this.sweep(this.now() - days * 86_400_000);
  }

  /** Deletes every shot (Settings: "Delete screenshots now"), whatever its file time says. */
  clear(): number {
    return this.sweep(null);
  }

  private sweep(cutoff: number | null): number {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!/^[0-9a-f]{24}\.(jpg|json)$/.test(name)) continue;
      const file = path.join(this.dir, name);
      try {
        if (cutoff === null || fs.statSync(file).mtimeMs < cutoff) {
          fs.rmSync(file, { force: true });
          if (name.endsWith('.jpg')) removed += 1;
        }
      } catch {
        // gone already
      }
    }
    return removed;
  }
}
