// Settings → Updates (docs/decisions/0017; the owner chose "check, then ask").
//
// - AEL asks GitHub's API for the latest published release of mkshk/ael (drafts and prereleases are not
//   "latest"): 10 seconds after it starts and every 6 hours after, while automatic checks are on (the
//   default; Settings turns them off), and whenever the person presses Check now. The request carries
//   AEL's version in its User-Agent and nothing else: no identifier, no telemetry.
// - A newer version is only announced. Copies that can update themselves (./kind.ts) download it when the
//   person clicks Download (electron-updater, ./updater.ts, checks its SHA-512 against the release's
//   latest*.yml) and install it when AEL restarts: on Restart now, or the next time AEL quits. Other
//   copies show a button that opens the release page.
// - Downloading, installing, opening the release page and turning automatic checks on or off need a
//   click or a key press just before (the presence gate): the renderer cannot start them by itself.
// - The release notes are shown as plain text, never as HTML, and the release page AEL opens is built
//   from the version (https://github.com/mkshk/ael/releases/tag/v…), never taken from the response.
import fs from 'node:fs';
import { z } from 'zod';
import type { IpcResult } from '../../shared/ipc';
import { CHECK_EVERY_MS, type Release, type UpdatesInfo, type UpdateState } from '../../shared/updates';
import type { InvokeContext } from '../ipc';
import type { PresenceGate } from '../presence';
import { writePrivate } from '../setup/fs-util';
import type { InstallKind } from './kind';

export const RELEASES_REPO = 'mkshk/ael';
export const RELEASES_API = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
export const RELEASES_PAGE = `https://github.com/${RELEASES_REPO}/releases`;

/** The first automatic check, after AEL starts: late enough not to slow the start. */
export const FIRST_CHECK_MS = 10_000;
/** Check now presses closer together than this reuse the last answer (GitHub allows 60 requests an hour). */
const MIN_GAP_MS = 10_000;
const MAX_RESPONSE = 1_000_000;

export class UpdatesError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UpdatesError';
  }
}

// ---------------------------------------------------------------- versions

const VERSION = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isVersion(text: string): boolean {
  return text.length <= 64 && VERSION.test(text);
}

/** Semantic-version precedence (semver.org, item 11): negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const ma = VERSION.exec(a);
  const mb = VERSION.exec(b);
  if (!ma || !mb) throw new UpdatesError('bad_version', `not a version: ${!ma ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d !== 0) return d;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === undefined || pb === undefined) return pa === pb ? 0 : pa === undefined ? 1 : -1;
  const xa = pa.split('.');
  const xb = pb.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const ia = xa[i];
    const ib = xb[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      const d = Number(ia) - Number(ib);
      if (d !== 0) return d;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

// ---------------------------------------------------------------- GitHub's answer

/** The fields AEL reads of GET /repos/{owner}/{repo}/releases/latest; GitHub sends many more. */
const GitHubReleaseSchema = z.object({
  tag_name: z.string().max(100),
  name: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  published_at: z.string().nullable().optional(),
  draft: z.boolean().optional(),
  prerelease: z.boolean().optional(),
});

/** Plain text, without control characters other than new lines and tabs, at most `max` characters. */
export function plainText(text: string, max: number): string {
  const clean = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

/** The release GitHub describes, or null when it is not a usable published release. */
export function releaseFrom(json: unknown): Release | null {
  const parsed = GitHubReleaseSchema.safeParse(json);
  if (!parsed.success || parsed.data.draft || parsed.data.prerelease) return null;
  const version = parsed.data.tag_name.replace(/^v/, '');
  if (!isVersion(version)) return null;
  const published = parsed.data.published_at ?? null;
  return {
    version,
    name: plainText(parsed.data.name || `AEL ${version}`, 200),
    notes: plainText(parsed.data.body ?? '', 4000),
    publishedAt: published && published.length <= 40 && !Number.isNaN(Date.parse(published)) ? published : null,
  };
}

// ---------------------------------------------------------------- the manager

/** electron-updater, for the copies that update themselves (./updater.ts). */
export interface UpdaterLike {
  /** Finds the newest release for this computer, downloads it and checks it; resolves with its version. */
  download(onProgress: (percent: number) => void): Promise<string>;
  /** Runs the downloaded installer and quits AEL. */
  install(): void;
}

export interface UpdatesDeps {
  version: string;
  kind: InstallKind;
  /** <settings>/updates.json: whether AEL checks by itself. */
  settingsFile: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The releases API; only tests point it elsewhere (a loopback server). */
  api?: string;
  /** Created on first use, and only in auto mode. */
  updater(): Promise<UpdaterLike>;
  /**
   * Before installing: closes the Workspace editor (it may ask about unsaved changes) and stops the
   * engine and everything else cleanly, since the installer closes AEL within seconds. False: not now.
   */
  prepareInstall(): Promise<boolean>;
  emit(info: UpdatesInfo): void;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  now?: () => number;
  firstCheckMs?: number;
  intervalMs?: number;
}

const SettingsSchema = z.object({ automatic: z.boolean() });

export class UpdatesManager {
  private automatic: boolean;
  private state: UpdateState = 'idle';
  private latest: Release | null = null;
  private checkedAt: number | null = null;
  private progress: number | null = null;
  private error: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private checking: Promise<UpdatesInfo> | null = null;
  private lastRequestAt = -Infinity;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly deps: UpdatesDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.automatic = this.readSettings();
  }

  info(): UpdatesInfo {
    return {
      version: this.deps.version,
      mode: this.deps.kind.mode,
      why: this.deps.kind.why,
      automatic: this.automatic,
      state: this.state,
      checkedAt: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
      latest: this.latest,
      progress: this.state === 'downloading' || this.state === 'ready' ? this.progress : null,
      error: this.error,
    };
  }

  /** Starts the automatic checks, if they are on. */
  start(): void {
    if (this.deps.kind.mode === 'off' || !this.automatic) return;
    this.schedule(this.deps.firstCheckMs ?? FIRST_CHECK_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  setAutomatic(on: boolean): UpdatesInfo {
    if (this.deps.kind.mode === 'off') throw new UpdatesError('updates_off', 'A development build of AEL does not check for updates.');
    this.automatic = on;
    writePrivate(this.deps.settingsFile, `${JSON.stringify({ automatic: on }, null, 2)}\n`);
    this.deps.log.info('updates', on ? 'automatic update checks are on' : 'automatic update checks are off');
    if (on) this.schedule(this.deps.firstCheckMs ?? FIRST_CHECK_MS);
    else if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.changed();
  }

  /** Asks GitHub for the latest release. `automatic`: a timer asked, not the person (a failure stays quiet). */
  check(automatic = false): Promise<UpdatesInfo> {
    if (this.deps.kind.mode === 'off') return Promise.reject(new UpdatesError('updates_off', 'A development build of AEL does not check for updates.'));
    if (this.checking) return this.checking;
    if (this.state === 'downloading' || this.state === 'ready') return Promise.resolve(this.info());
    if (this.now() - this.lastRequestAt < MIN_GAP_MS) return Promise.resolve(this.info());
    this.checking = this.runCheck(automatic).finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async runCheck(automatic: boolean): Promise<UpdatesInfo> {
    const before = { state: this.state, error: this.error };
    this.lastRequestAt = this.now();
    this.state = 'checking';
    this.error = null;
    this.changed();
    try {
      const release = await this.fetchLatest();
      this.checkedAt = this.now();
      const newer = release !== null && compareVersions(release.version, this.deps.version) > 0;
      this.latest = newer ? release : null;
      this.state = newer ? 'available' : 'idle';
      if (newer) this.deps.log.info('updates', `AEL ${release.version} is available (this is ${this.deps.version})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('updates', `could not check for updates: ${message}`);
      if (automatic) {
        this.state = before.state === 'checking' ? 'idle' : before.state;
        this.error = before.error;
      } else {
        this.state = 'error';
        this.error = plainText(message, 500);
      }
    }
    return this.changed();
  }

  private async fetchLatest(): Promise<Release | null> {
    let response: Response;
    try {
      response = await this.deps.fetch(this.deps.api ?? RELEASES_API, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `AEL/${this.deps.version}`, 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new UpdatesError('network', `Could not reach GitHub: ${error instanceof Error ? error.message : String(error)}`);
    }
    // No published release yet: nothing newer.
    if (response.status === 404) return null;
    if (response.status === 403 || response.status === 429) throw new UpdatesError('rate_limited', 'GitHub asked AEL to wait before checking again. Try again in an hour.');
    if (!response.ok) throw new UpdatesError('bad_response', `GitHub answered ${response.status}.`);
    const text = await response.text();
    if (text.length > MAX_RESPONSE) throw new UpdatesError('bad_response', 'GitHub sent an answer AEL does not understand.');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpdatesError('bad_response', 'GitHub sent an answer AEL does not understand.');
    }
    return releaseFrom(json);
  }

  /** Downloads the newer version (auto mode). Progress arrives as updates:changed events. */
  download(): UpdatesInfo {
    if (this.deps.kind.mode !== 'auto') throw new UpdatesError('not_supported', 'This copy of AEL cannot install updates by itself: download the new version from the release page.');
    if (this.state === 'downloading' || this.state === 'ready') return this.info();
    if (!this.latest) throw new UpdatesError('no_update', 'There is no newer version to download. Check for updates first.');
    this.state = 'downloading';
    this.progress = 0;
    this.error = null;
    void this.runDownload(this.latest.version);
    return this.changed();
  }

  private async runDownload(expected: string): Promise<void> {
    let shown = -1;
    try {
      const updater = await this.deps.updater();
      const version = await updater.download((percent) => {
        if (this.stopped || !Number.isFinite(percent)) return;
        this.progress = Math.max(0, Math.min(100, percent));
        if (Math.floor(this.progress) !== shown) {
          shown = Math.floor(this.progress);
          this.changed();
        }
      });
      if (!isVersion(version) || compareVersions(version, this.deps.version) <= 0) throw new UpdatesError('bad_response', `GitHub offered ${version}, which is not newer than this version.`);
      if (version !== expected) this.deps.log.warn('updates', `downloaded ${version}; GitHub's latest release said ${expected}`);
      this.state = 'ready';
      this.progress = 100;
      this.deps.log.info('updates', `AEL ${version} is downloaded; it installs when AEL restarts`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.warn('updates', `the download failed: ${message}`);
      this.state = 'error';
      this.progress = null;
      this.error = plainText(`The download failed: ${message}`, 500);
    }
    if (!this.stopped) this.changed();
  }

  /** Restarts AEL into the downloaded version. */
  async install(): Promise<UpdatesInfo> {
    if (this.state !== 'ready') throw new UpdatesError('not_ready', 'Download the update first.');
    if (!(await this.deps.prepareInstall())) return this.info();
    this.deps.log.info('updates', 'restarting to install the update');
    (await this.deps.updater()).install();
    return this.info();
  }

  /** The page of the newer release, or of all releases. */
  releaseUrl(): string {
    return this.latest ? `${RELEASES_PAGE}/tag/v${this.latest.version}` : RELEASES_PAGE;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check(true)
        .catch(() => undefined)
        .finally(() => {
          if (this.automatic && !this.timer) this.schedule(this.deps.intervalMs ?? CHECK_EVERY_MS);
        });
    }, ms);
    this.timer.unref?.();
  }

  private readSettings(): boolean {
    try {
      const parsed = SettingsSchema.safeParse(JSON.parse(fs.readFileSync(this.deps.settingsFile, 'utf8')));
      return parsed.success ? parsed.data.automatic : true;
    } catch {
      return true;
    }
  }

  private changed(): UpdatesInfo {
    const info = this.info();
    if (!this.stopped) this.deps.emit(info);
    return info;
  }
}

// ---------------------------------------------------------------- IPC

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof UpdatesError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export function updatesHandlers(
  updates: UpdatesManager,
  presence: PresenceGate,
  log: { warn(area: string, message: string): void },
  openExternal: (url: string) => void,
) {
  const withPresence = <T>(sender: { id: number }, what: string, work: () => T | Promise<T>): Promise<IpcResult<T>> =>
    guard(() => {
      if (!presence.consume(sender.id)) {
        log.warn('updates', `refused to ${what}: no click or key press in the app just before`);
        throw new UpdatesError('presence_required', 'Do it with a click or a key press on the button.');
      }
      return work();
    });
  return {
    updatesInfo: (_: InvokeContext) => guard(() => updates.info()),
    updatesCheck: (_: InvokeContext) => guard(() => updates.check()),
    updatesSetAutomatic: ({ sender }: InvokeContext, on: boolean) => withPresence(sender, 'change automatic update checks', () => updates.setAutomatic(on)),
    updatesDownload: ({ sender }: InvokeContext) => withPresence(sender, 'download an update', () => updates.download()),
    updatesInstall: ({ sender }: InvokeContext) => withPresence(sender, 'install an update', () => updates.install()),
    updatesOpenRelease: ({ sender }: InvokeContext) =>
      withPresence(sender, 'open the release page', () => {
        openExternal(updates.releaseUrl());
        return null;
      }),
  };
}
