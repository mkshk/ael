// The latest GitHub Release and its installers, for the download page.
//
// Asset names follow AEL-<version>-<os>-<arch>.<ext>, for example AEL-0.9.0-mac-arm64.dmg,
// AEL-0.9.0-win-x64.exe or AEL-0.9.0-linux-x64.AppImage (app/scripts/package.mjs builds them).
// GitHub gives each asset a SHA-256 digest, which the page shows next to the link.

import { REPO } from './site';
import type { Arch, Os } from './platform';

export type Target = `${Os}-${Arch}`;
export const TARGETS: Target[] = ['mac-arm64', 'mac-x64', 'windows-x64', 'linux-x64', 'windows-arm64', 'linux-arm64'];

export interface Asset {
  name: string;
  url: string;
  size: number;
  sha256: string | null;
  /** What it is, in words: "Disk image", "Installer", ... */
  kind: string;
}

export interface Release {
  tag: string;
  name: string;
  url: string;
  publishedAt: string;
  downloads: Partial<Record<Target, Asset[]>>;
  /** A SHA256SUMS file, when the release has one. */
  checksums: Asset | null;
}

const KINDS: [RegExp, Os, string][] = [
  [/\.dmg$/i, 'mac', 'Disk image'],
  [/-mac-[a-z0-9]+\.zip$/i, 'mac', 'Zip archive'],
  [/\.exe$/i, 'windows', 'Installer'],
  [/-win-[a-z0-9]+\.zip$/i, 'windows', 'Portable zip'],
  [/\.msi$/i, 'windows', 'Windows Installer package'],
  [/\.appimage$/i, 'linux', 'AppImage'],
  [/\.deb$/i, 'linux', 'Debian and Ubuntu package'],
  [/\.rpm$/i, 'linux', 'Fedora and RHEL package'],
  [/-linux-[a-z0-9]+\.tar\.gz$/i, 'linux', 'Archive'],
];

const SKIP = /\.(blockmap|yml|yaml|sig|asc)$/i;

function archOf(name: string): Arch | null {
  if (/(arm64|aarch64)/i.test(name)) return 'arm64';
  if (/(x64|x86_64|amd64)/i.test(name)) return 'x64';
  return null;
}

/** Where an asset belongs, or null when it is not an installer for a known system. */
export function classify(name: string): { target: Target; kind: string } | null {
  // Only the app's installers: a release may also carry engine bundles and update metadata.
  if (!name.startsWith('AEL-') || SKIP.test(name)) return null;
  for (const [pattern, os, kind] of KINDS) {
    if (!pattern.test(name)) continue;
    const arch = archOf(name);
    return arch ? { target: `${os}-${arch}`, kind } : null;
  }
  return null;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

function downloadUrl(value: unknown): string | null {
  const url = text(value);
  return url && url.startsWith(`https://github.com/${REPO}/releases/download/`) ? url : null;
}

/** The release from the GitHub REST API's JSON; null when it is not a usable release. */
export function parseRelease(json: unknown): Release | null {
  if (!isObject(json) || json.draft === true || json.prerelease === true) return null;
  const tag = text(json.tag_name);
  const url = text(json.html_url);
  if (!tag || !url || !url.startsWith(`https://github.com/${REPO}/releases/`)) return null;
  const downloads: Release['downloads'] = {};
  let checksums: Asset | null = null;
  for (const raw of Array.isArray(json.assets) ? json.assets : []) {
    if (!isObject(raw)) continue;
    const name = text(raw.name);
    const href = downloadUrl(raw.browser_download_url);
    if (!name || !href) continue;
    const digest = text(raw.digest);
    const asset: Asset = {
      name,
      url: href,
      size: typeof raw.size === 'number' ? raw.size : 0,
      sha256: digest && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest.slice('sha256:'.length) : null,
      kind: '',
    };
    if (/^SHA256SUMS(\.txt)?$/i.test(name)) {
      checksums = { ...asset, kind: 'Checksums' };
      continue;
    }
    const found = classify(name);
    if (!found) continue;
    (downloads[found.target] ??= []).push({ ...asset, kind: found.kind });
  }
  return { tag, name: text(json.name) ?? tag, url, publishedAt: text(json.published_at) ?? '', downloads, checksums };
}

export type LatestRelease = { state: 'ready'; release: Release } | { state: 'none' } | { state: 'unavailable' };

/** Asks GitHub for the latest release. Next caches the answer for ten minutes. */
export async function latestRelease(fetchImpl: typeof fetch = fetch): Promise<LatestRelease> {
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ael-website' },
      signal: AbortSignal.timeout(10_000),
      next: { revalidate: 600 },
    } as RequestInit);
    if (response.status === 404) return { state: 'none' };
    if (!response.ok) return { state: 'unavailable' };
    const release = parseRelease(await response.json());
    return release ? { state: 'ready', release } : { state: 'none' };
  } catch {
    return { state: 'unavailable' };
  }
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const TARGET_LABELS: Record<Target, string> = {
  'mac-arm64': 'macOS, Apple Silicon',
  'mac-x64': 'macOS, Intel',
  'windows-x64': 'Windows, x64',
  'windows-arm64': 'Windows, Arm',
  'linux-x64': 'Linux, x64',
  'linux-arm64': 'Linux, Arm',
};
