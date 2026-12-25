// Types for the parts of package.mjs that tests import.
export type Target = 'linux-x64' | 'win-x64' | 'mac-x64' | 'mac-arm64';
export const TARGETS: Record<Target, { platform: unknown; arch: unknown; installers: string[] }>;
export const PUBLISH: { provider: 'github'; owner: string; repo: string; releaseType: 'draft' };
export interface SigningPlan {
  mac: 'developer-id' | 'ad-hoc' | null;
  notarize: boolean;
  win: 'azure' | 'certificate' | 'unsigned' | null;
  signed: boolean;
}
export function signingPlan(target: string, env: Record<string, string | undefined>): SigningPlan;
export function artifactName(target: string): string;
export const FUSES: Record<string, boolean>;
