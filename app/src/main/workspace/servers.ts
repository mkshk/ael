// The Servers panel (docs/desktop-app.md, "Workspace"): the TCP ports that programs started in
// the editor's terminals and tasks listen on, for Preview, Show output and Stop.
//
// The editor reports its terminals and tasks (Theia's id and the OS process id of each; see
// editor/ael-theia/src/node/process-list.ts). This module lists the machine's processes and
// listening sockets, and keeps the listeners that descend from one of those terminals. Theia's
// own helper processes are not terminals, so their ports never show.
//
// A listening socket can also reach a terminal without anyone in it opening a port: a process
// that spawns children passes on every descriptor not marked close-on-exec, and some programs
// leave sockets unmarked (Chromium's remote-debugging port, for one, reaches the editor server
// and every shell it starts). Such a socket is held by the terminal's ancestors too, so a port
// that an ancestor holds is never listed.
//
// Listing, per platform, with what every installation has:
// - Linux: /proc (stat for the process tree, net/tcp and net/tcp6 for listeners, fd/ for which
//   process owns a socket).
// - macOS: ps for the process tree, lsof for listeners.
// - Windows: one PowerShell run for both: Win32_Process and Get-NetTCPConnection (netstat's
//   "LISTENING" is translated on non-English Windows, so it is not parsed).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceServer } from '../../shared/workspace';
import type { EditorProcess } from './protocol';

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
}

export interface Listener {
  pid: number;
  port: number;
  address: string;
}

export interface SystemProbe {
  /** Every process: id, parent and name. */
  processes(): Promise<ProcessInfo[]>;
  /** Listening TCP sockets of these processes. */
  listeners(pids: ReadonlySet<number>): Promise<Listener[]>;
  /** Better names than processes() gives, where the platform has them. */
  names?(pids: readonly number[]): Promise<Map<number, string>>;
}

export type Run = (command: string, args: string[], timeoutMs: number) => Promise<string>;

export const run: Run = (command, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      // lsof exits 1 when it finds nothing; its output is still the answer.
      if (error && !stdout) reject(error);
      else resolve(stdout);
    });
  });

/** Loopback or every interface: what a preview at http://localhost:<port> reaches. */
export function isLocalAddress(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, '').toLowerCase();
  return a === '*' || a === '0.0.0.0' || a === '::' || a === '::1' || a === '::ffff:127.0.0.1' || a.startsWith('127.');
}

/** The listeners that descend from the editor's terminals, one per port, sorted by port. */
export function findServers(
  roots: readonly EditorProcess[],
  processes: readonly ProcessInfo[],
  listeners: readonly Listener[],
  ignorePorts: ReadonlySet<number> = new Set(),
): WorkspaceServer[] {
  const children = new Map<number, number[]>();
  const byPid = new Map<number, ProcessInfo>();
  for (const p of processes) {
    byPid.set(p.pid, p);
    if (p.ppid !== p.pid) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  }
  const terminalOf = descendants(roots, children);
  const above = ancestors(roots, byPid, terminalOf);
  const inherited = new Set(listeners.filter((l) => above.has(l.pid)).map((l) => l.port));
  const seen = new Map<number, WorkspaceServer>();
  for (const l of listeners) {
    const terminalId = terminalOf.get(l.pid);
    if (terminalId === undefined || ignorePorts.has(l.port) || inherited.has(l.port) || !isLocalAddress(l.address) || seen.has(l.port)) continue;
    seen.set(l.port, { port: l.port, pid: l.pid, name: byPid.get(l.pid)?.name ?? '', terminalId, url: `http://localhost:${l.port}/` });
  }
  return [...seen.values()].sort((a, b) => a.port - b.port);
}

/** Every process at or below one of the roots, with the root's terminal id. */
export function descendants(roots: readonly EditorProcess[], children: ReadonlyMap<number, number[]>): Map<number, number> {
  const out = new Map<number, number>();
  for (const root of roots) {
    const stack = [root.pid];
    while (stack.length) {
      const pid = stack.pop()!;
      if (out.has(pid)) continue;
      out.set(pid, root.terminalId);
      stack.push(...(children.get(pid) ?? []));
    }
  }
  return out;
}

/** The processes above the roots (the editor server, the app, ...), outside the terminals' trees. */
export function ancestors(roots: readonly EditorProcess[], byPid: ReadonlyMap<number, ProcessInfo>, below: ReadonlyMap<number, number>): Set<number> {
  const out = new Set<number>();
  for (const root of roots) {
    let pid = byPid.get(root.pid)?.ppid;
    for (let steps = 0; pid !== undefined && pid > 1 && steps < 64 && !out.has(pid); steps++) {
      if (!below.has(pid)) out.add(pid);
      pid = byPid.get(pid)?.ppid;
    }
  }
  return out;
}

// ---- Linux ---------------------------------------------------------------------------------

/**
 * The program's name from /proc/<pid>/cmdline: the first argument's base name, without the "-"
 * of a login shell. (stat's name is the main thread's, and Node.js 24 calls that "node-MainThread".)
 */
export function nameFromCmdline(cmdline: string): string | null {
  const first = cmdline.split('\0')[0]?.trim();
  if (!first) return null;
  return path.posix.basename(first).replace(/^-/, '') || null;
}

/** One line of /proc/<pid>/stat: "pid (comm) state ppid ...". The name may hold spaces and parentheses. */
export function parseProcStat(text: string): ProcessInfo | null {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) return null;
  return { pid, ppid, name: text.slice(open + 1, close) };
}

function hexToIpv4(hex: string): string {
  const n = Number.parseInt(hex, 16);
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.');
}

function hexToIpv6(hex: string): string {
  const groups: string[] = [];
  for (let word = 0; word < 4; word++) {
    const w = hex.slice(word * 8, word * 8 + 8);
    // Each 32-bit word is in host (little-endian) order.
    const bytes = [w.slice(6, 8), w.slice(4, 6), w.slice(2, 4), w.slice(0, 2)].join('');
    groups.push(bytes.slice(0, 4), bytes.slice(4, 8));
  }
  const full = groups.map((g) => Number.parseInt(g, 16).toString(16)).join(':');
  if (full === '0:0:0:0:0:0:0:0') return '::';
  if (full === '0:0:0:0:0:0:0:1') return '::1';
  if (full.startsWith('0:0:0:0:0:ffff:')) {
    const tail = groups.slice(6).join('');
    return `::ffff:${[0, 2, 4, 6].map((i) => Number.parseInt(tail.slice(i, i + 2), 16)).join('.')}`;
  }
  return full;
}

/** Listening sockets in /proc/net/tcp or tcp6: the socket inode, address and port. */
export function parseProcNetTcp(text: string, v6: boolean): { inode: number; address: string; port: number }[] {
  const out: { inode: number; address: string; port: number }[] = [];
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10 || cols[3] !== '0A') continue;
    const [addr, portHex] = (cols[1] ?? '').split(':');
    const inode = Number(cols[9]);
    if (!addr || !portHex || !Number.isSafeInteger(inode) || inode === 0) continue;
    out.push({ inode, address: v6 ? hexToIpv6(addr) : hexToIpv4(addr), port: Number.parseInt(portHex, 16) });
  }
  return out;
}

export function linuxProbe(proc = '/proc'): SystemProbe {
  return {
    async processes() {
      const out: ProcessInfo[] = [];
      for (const entry of await fs.promises.readdir(proc)) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const info = parseProcStat(await fs.promises.readFile(path.join(proc, entry, 'stat'), 'utf8'));
          if (info) out.push(info);
        } catch {
          // The process has exited.
        }
      }
      return out;
    },
    async listeners(pids) {
      const sockets = new Map<number, { address: string; port: number }>();
      for (const [file, v6] of [['tcp', false], ['tcp6', true]] as const) {
        try {
          for (const s of parseProcNetTcp(await fs.promises.readFile(path.join(proc, 'net', file), 'utf8'), v6)) sockets.set(s.inode, s);
        } catch {
          // No IPv6 on this machine.
        }
      }
      const out: Listener[] = [];
      if (sockets.size === 0) return out;
      for (const pid of pids) {
        let fds: string[];
        try {
          fds = await fs.promises.readdir(path.join(proc, String(pid), 'fd'));
        } catch {
          continue;
        }
        for (const fd of fds) {
          let target: string;
          try {
            target = await fs.promises.readlink(path.join(proc, String(pid), 'fd', fd));
          } catch {
            continue;
          }
          const match = /^socket:\[(\d+)\]$/.exec(target);
          const socket = match ? sockets.get(Number(match[1])) : undefined;
          if (socket) out.push({ pid, ...socket });
        }
      }
      return out;
    },
    async names(pids) {
      const out = new Map<number, string>();
      for (const pid of pids) {
        try {
          const name = nameFromCmdline(await fs.promises.readFile(path.join(proc, String(pid), 'cmdline'), 'utf8'));
          if (name) out.set(pid, name.slice(0, 255));
        } catch {
          // The process has exited.
        }
      }
      return out;
    },
  };
}

// ---- macOS ---------------------------------------------------------------------------------

/** `ps -A -o pid=,ppid=,comm=` */
export function parsePs(text: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) out.push({ pid: Number(match[1]), ppid: Number(match[2]), name: path.posix.basename(match[3]!.trim()) });
  }
  return out;
}

/** `lsof -nP -iTCP -sTCP:LISTEN -F pn`: "p<pid>" lines, then "n<address>:<port>" lines. */
export function parseLsof(text: string): Listener[] {
  const out: Listener[] = [];
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && pid > 0) {
      const name = line.slice(1).split('->')[0]!;
      const colon = name.lastIndexOf(':');
      const port = Number(name.slice(colon + 1));
      if (colon > 0 && Number.isInteger(port) && port > 0) out.push({ pid, port, address: name.slice(0, colon) });
    }
  }
  return out;
}

export function macProbe(exec: Run = run): SystemProbe {
  return {
    async processes() {
      return parsePs(await exec('/bin/ps', ['-A', '-o', 'pid=,ppid=,comm='], 10_000));
    },
    async listeners(pids) {
      if (pids.size === 0) return [];
      const list = [...pids].slice(0, 2000).join(',');
      try {
        return parseLsof(await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', list, '-iTCP', '-sTCP:LISTEN', '-F', 'pn'], 10_000));
      } catch (error) {
        // lsof exits 1, printing nothing, when none of these processes listens.
        if ((error as { code?: unknown }).code === 1) return [];
        throw error;
      }
    },
  };
}

// ---- Windows -------------------------------------------------------------------------------

/** A constant script: it takes no input. One line per process ("P pid ppid name"), then per listener ("L pid address port"). */
export const WINDOWS_SCRIPT = [
  '$ErrorActionPreference = "SilentlyContinue"',
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name | ForEach-Object { "P $($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }',
  'Get-NetTCPConnection -State Listen | ForEach-Object { "L $($_.OwningProcess) $($_.LocalAddress) $($_.LocalPort)" }',
].join('; ');

export function parseWindowsProbe(text: string): { processes: ProcessInfo[]; listeners: Listener[] } {
  const processes: ProcessInfo[] = [];
  const listeners: Listener[] = [];
  for (const line of text.split(/\r?\n/)) {
    let match = /^P (\d+) (\d+) (.*)$/.exec(line);
    if (match) {
      processes.push({ pid: Number(match[1]), ppid: Number(match[2]), name: match[3]!.trim() });
      continue;
    }
    match = /^L (\d+) (\S+) (\d+)$/.exec(line);
    if (match) listeners.push({ pid: Number(match[1]), address: match[2]!, port: Number(match[3]) });
  }
  return { processes, listeners };
}

export function windowsProbe(exec: Run = run, env: Record<string, string | undefined> = process.env): SystemProbe {
  const powershell = path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Both lists come from one run; listeners() reuses the run processes() started.
  let last: Promise<{ processes: ProcessInfo[]; listeners: Listener[] }> | null = null;
  const probe = () => exec(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT], 20_000).then(parseWindowsProbe);
  return {
    async processes() {
      last = probe();
      return (await last).processes;
    },
    async listeners(pids) {
      const result = await (last ?? probe());
      last = null;
      return result.listeners.filter((l) => pids.has(l.pid));
    },
  };
}

export function probeFor(platform: NodeJS.Platform): SystemProbe {
  if (platform === 'win32') return windowsProbe();
  if (platform === 'darwin') return macProbe();
  return linuxProbe();
}

/** The workspace's servers now. `editorPort` is the editor server's own port, never listed. */
export async function listServers(roots: readonly EditorProcess[], probe: SystemProbe, editorPort: number | null): Promise<WorkspaceServer[]> {
  if (roots.length === 0) return [];
  const processes = await probe.processes();
  const children = new Map<number, number[]>();
  const byPid = new Map<number, ProcessInfo>();
  for (const p of processes) {
    byPid.set(p.pid, p);
    if (p.ppid !== p.pid) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  }
  const below = descendants(roots, children);
  // The ancestors' sockets too, to tell an inherited one from a server.
  const pids = new Set([...below.keys(), ...ancestors(roots, byPid, below)]);
  const listeners = await probe.listeners(pids);
  const servers = findServers(roots, processes, listeners, new Set(editorPort ? [editorPort] : []));
  if (!probe.names || servers.length === 0) return servers;
  const names = await probe.names(servers.map((s) => s.pid));
  return servers.map((s) => ({ ...s, name: names.get(s.pid) ?? s.name }));
}

export interface Killer {
  kill(pid: number, signal: NodeJS.Signals): void;
  alive(pid: number): boolean;
  /** Windows: ends the process and its children. */
  taskkill?(pid: number): Promise<void>;
}

export const systemKiller = (platform: NodeJS.Platform, exec: Run = run, env: Record<string, string | undefined> = process.env): Killer => ({
  kill: (pid, signal) => process.kill(pid, signal),
  alive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
  ...(platform === 'win32'
    ? { taskkill: async (pid: number) => void (await exec(path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], 10_000)) }
    : {}),
});

/** Stops a server's process: SIGTERM, then SIGKILL if it is still there after `graceMs`. */
export async function stopProcess(pid: number, killer: Killer, graceMs = 3_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  if (killer.taskkill) {
    await killer.taskkill(pid);
    return;
  }
  killer.kill(pid, 'SIGTERM');
  for (let waited = 0; waited < graceMs; waited += 100) {
    if (!killer.alive(pid)) return;
    await sleep(100);
  }
  if (killer.alive(pid)) killer.kill(pid, 'SIGKILL');
}
