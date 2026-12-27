// Performance budgets (docs/performance.md): how long AEL takes to show its first screen and to have the
// engine ready, and how much memory everything it started takes while idle. The figures go to
// test-results/performance/<platform>.json, which CI uploads with the rest of test-results.
//
// AEL_PERF_REPORT_ONLY=1 measures without enforcing the budgets. On the Intel macOS runner the times are only
// reported: the whole E2E step runs about 4 times slower there, with stalls (playwright.config.ts). Memory is
// enforced everywhere.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { appDir, engineState, engineStatus, launch, mainNow, nav, waitOnMainClock } from './helpers';

/** The budgets, on a computer with 4 cores, 8 GB of memory and an SSD (docs/performance.md, "Budgets"). */
export const BUDGETS = {
  /** From starting the program to the main screen drawn, in milliseconds. */
  firstScreenMs: 4_000,
  /** From starting the program to the engine answering, in milliseconds. */
  engineReadyMs: 10_000,
  /** Everything AEL started, 30 seconds after the engine is ready, in megabytes. */
  idleMemoryMb: 800,
} as const;

const IDLE_MS = 30_000;

interface Proc {
  pid: number;
  ppid: number;
  /** Resident memory (the working set on Windows), in bytes. */
  bytes: number;
  name: string;
}

/** Every process on the computer, with its parent and memory. */
function processes(): Proc[] {
  if (process.platform === 'win32') {
    const script =
      'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2} {3}" -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, $_.Name }';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    return parse(out, 1);
  }
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8' });
  return parse(out, 1024);
}

function parse(out: string, unit: number): Proc[] {
  const procs: Proc[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]) * unit, name: m[4]!.trim() });
  }
  return procs;
}

/**
 * What a process takes, in bytes. On Linux its proportional set size: pages it shares with other processes
 * count in part. Chromium's zygote processes share most of their pages with the browser process, and their
 * resident sizes would count those pages three times (about 200 MB on the Ubuntu runner). Elsewhere the
 * resident size (the working set on Windows), as `ps` and Windows report it.
 */
function taken(p: Proc): number {
  if (process.platform !== 'linux') return p.bytes;
  try {
    const m = /^Pss:\s+(\d+) kB/m.exec(fs.readFileSync(`/proc/${p.pid}/smaps_rollup`, 'utf8'));
    return m ? Number(m[1]) * 1024 : p.bytes;
  } catch {
    return p.bytes;
  }
}

/** `root` and every process below it. */
function tree(procs: Proc[], root: number): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of procs) if (p.pid !== p.ppid) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const found: Proc[] = [];
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const self = procs.find((p) => p.pid === pid);
    if (self) found.push(self);
    for (const child of children.get(pid) ?? []) stack.push(child.pid);
  }
  return found;
}

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));

test('performance: the first screen, the engine ready, and the memory at idle stay within the budgets', async () => {
  test.setTimeout(120_000);
  const started = Date.now();
  const { app, page } = await launch();
  await expect(nav(page)).toBeVisible({ timeout: 60_000 });
  const firstScreenMs = Date.now() - started;
  await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
  const engineReadyMs = Date.now() - started;

  await waitOnMainClock(app, await mainNow(app), IDLE_MS);

  const mainPid = await app.evaluate(() => process.pid);
  const enginePid = (await engineStatus(page)).pid;
  const all = tree(processes(), mainPid);
  const engine = enginePid === undefined ? [] : tree(processes(), enginePid);
  const electronMetrics = await app.evaluate(({ app: electronApp }) =>
    electronApp.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, kb: m.memory.workingSetSize })),
  );
  const enginePids = new Set(engine.map((p) => p.pid));
  const role = (p: Proc) =>
    electronMetrics.find((m) => m.pid === p.pid)?.type ?? (enginePids.has(p.pid) ? `engine (${path.basename(p.name)})` : path.basename(p.name));

  const result = {
    platform: `${process.platform}-${process.arch}`,
    ci: !!process.env.CI,
    firstScreenMs,
    engineReadyMs,
    idleMemoryMb: mb(all.reduce((sum, p) => sum + taken(p), 0)),
    engineMemoryMb: mb(engine.reduce((sum, p) => sum + taken(p), 0)),
    /** The plain sum of resident sizes, shared pages counted once per process. */
    residentSumMb: mb(all.reduce((sum, p) => sum + p.bytes, 0)),
    electronMemoryMb: Math.round(electronMetrics.reduce((sum, m) => sum + m.kb, 0) / 1024),
    processes: all.map((p) => ({ role: role(p), mb: mb(taken(p)), residentMb: mb(p.bytes) })).sort((a, b) => b.mb - a.mb),
    budgets: BUDGETS,
  };
  const dir = path.join(appDir, 'test-results', 'performance');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${result.platform}.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(
    `performance (${result.platform}): first screen ${firstScreenMs} ms, engine ready ${engineReadyMs} ms, ` +
      `idle memory ${result.idleMemoryMb} MB (engine ${result.engineMemoryMb} MB, Electron ${result.electronMemoryMb} MB; ` +
      `resident sizes add up to ${result.residentSumMb} MB) in ${all.length} processes`,
  );

  if (process.env.AEL_PERF_REPORT_ONLY === '1') return;
  expect.soft(result.idleMemoryMb, 'memory at idle, in MB').toBeLessThanOrEqual(BUDGETS.idleMemoryMb);
  if (process.env.CI && process.platform === 'darwin' && process.arch === 'x64') return;
  expect.soft(firstScreenMs, 'time to the first screen, in ms').toBeLessThanOrEqual(BUDGETS.firstScreenMs);
  expect.soft(engineReadyMs, 'time to the engine ready, in ms').toBeLessThanOrEqual(BUDGETS.engineReadyMs);
});
