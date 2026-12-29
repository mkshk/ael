// Types for the parts of release.mjs that tests import.
export const EXTENSIONS: Record<string, string>;
export function expectedInstallers(version: string): string[];
export function mergeMacYaml(texts: string[]): string;
export function sha256(file: string): string;
export function checksums(dir: string): string;
export function changesFile(version: string): string;
export function releaseNotes(input: { version: string; builds: Record<string, { engine?: string; signing?: { mac: string | null; notarized: boolean; win: string | null } }>; changes?: string }): string;
