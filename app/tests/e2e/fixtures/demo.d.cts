export interface Tap {
  url: string;
  app: string;
}
export const repoRoot: string;
export function baseEngineCommand(env?: Record<string, string | undefined>): string[];
export function tappedEngineCommand(tapFile: string, env?: Record<string, string | undefined>): string;
export function prepareDemo(dir: string): { dataDir: string; workDir: string };
export function waitForTap(tapFile: string, timeoutMs?: number): Promise<Tap>;
export function startTriageRun(tap: Tap, workDir: string): Promise<string>;
export function startDryRun(tap: Tap): Promise<string>;
export function settle(tap: Tap, runId: string, timeoutMs?: number): Promise<string>;
