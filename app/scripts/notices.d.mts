// Types for the parts of notices.mjs that tests import.
export interface LicenceText {
  label: string;
  text: string;
}
export interface Component {
  part: string;
  group?: string;
  name: string;
  version: string;
  licence: string;
  source?: string;
  purl?: string;
  hashes?: Record<string, string>;
  texts: LicenceText[];
  note?: string;
}
export function readmeLicence(markdown: string): string | null;
export function parseViteLicences(markdown: string): { name: string; version: string; licence: string; text: string }[];
export function lockPackages(text: string): { name: string; version: string }[];
export function downloadedComponents(repoDir: string, target: string): (Component & { group: string })[];
export function missingTexts(bundled: Component[]): Component[];
export function renderNotices(input: { version: string; target: string; bundled: Component[]; downloaded: Component[] }): string;
export function renderSbom(input: { version: string; target: string; commit: string | null; timestamp: string; bundled: Component[]; downloaded: Component[] }): {
  bomFormat: string;
  specVersion: string;
  serialNumber: string;
  metadata: { timestamp: string; component: { name: string; version: string } };
  components: { name: string; scope: string; properties: { name: string; value: string }[]; purl?: string; licenses?: unknown[] }[];
};
