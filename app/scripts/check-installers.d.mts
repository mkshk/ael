// Types for the parts of check-installers.mjs that tests import.
export interface UpdateYaml {
  version: string | null;
  path: string | null;
  sha512: string | null;
  files: { url: string; sha512?: string; size?: number; blockMapSize?: number }[];
}
export function parseUpdateYaml(text: string): UpdateYaml;
