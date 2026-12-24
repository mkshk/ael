import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ancestors,
  descendants,
  findServers,
  isLocalAddress,
  linuxProbe,
  listServers,
  macProbe,
  nameFromCmdline,
  parseLsof,
  parseProcNetTcp,
  parseProcStat,
  parsePs,
  parseWindowsProbe,
  probeFor,
  stopProcess,
  systemKiller,
  type Killer,
} from '../../../src/main/workspace/servers';
import { tempDir } from '../setup/helpers';

describe('reading process and socket lists', () => {
  it('reads /proc/<pid>/stat, whatever the process calls itself', () => {
    expect(parseProcStat('4242 (node) S 4100 4242 4100 0 -1')).toEqual({ pid: 4242, ppid: 4100, name: 'node' });
    expect(parseProcStat('7 (my (odd) name) R 1 7 7 0')).toEqual({ pid: 7, ppid: 1, name: 'my (odd) name' });
    expect(parseProcStat('garbage')).toBeNull();
  });

  it('reads listening sockets from /proc/net/tcp and tcp6', () => {
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0000000000000000 100 0 0 10 0',
      '   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 222 1 0000000000000000 100 0 0 10 0',
      '   2: 0100007F:9C40 0100007F:1435 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0000000000000000 20 4 30 10 -1',
    ].join('\n');
    expect(parseProcNetTcp(tcp, false)).toEqual([
      { inode: 111, address: '127.0.0.1', port: 5173 },
      { inode: 222, address: '0.0.0.0', port: 8080 },
    ]);
    const tcp6 = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:1435 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 444 1 0000000000000000 100 0 0 10 0',
      '   1: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0000000000000000 100 0 0 10 0',
      '   2: 0000000000000000FFFF00000100007F:22B8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 666 1 0000000000000000 100 0 0 10 0',
    ].join('\n');
    expect(parseProcNetTcp(tcp6, true)).toEqual([
      { inode: 444, address: '::1', port: 5173 },
      { inode: 555, address: '::', port: 3000 },
      { inode: 666, address: '::ffff:127.0.0.1', port: 8888 },
    ]);
  });

  it('names a Linux process by its first argument', () => {
    expect(nameFromCmdline('/home/me/.tools/node/bin/node\0server.js\0')).toBe('node');
    expect(nameFromCmdline('-bash\0')).toBe('bash');
    expect(nameFromCmdline('python3\0-m\0http.server\0')).toBe('python3');
    expect(nameFromCmdline('')).toBeNull();
  });

  it('reads ps and lsof on macOS', () => {
    expect(parsePs('    1     0 /sbin/launchd\n  501     1 /Applications/AEL.app/Contents/MacOS/AEL\n  777   501 node\n')).toEqual([
      { pid: 1, ppid: 0, name: 'launchd' },
      { pid: 501, ppid: 1, name: 'AEL' },
      { pid: 777, ppid: 501, name: 'node' },
    ]);
    expect(parseLsof('p777\nf23\nn127.0.0.1:5173\nf24\nn[::1]:5173\np888\nf5\nn*:3000\n')).toEqual([
      { pid: 777, port: 5173, address: '127.0.0.1' },
      { pid: 777, port: 5173, address: '[::1]' },
      { pid: 888, port: 3000, address: '*' },
    ]);
  });

  it("takes lsof's exit 1 with nothing printed for no listeners on macOS, and reports other failures", async () => {
    const failing = (error: Error & { code?: unknown }) => macProbe(async () => Promise.reject(error));
    expect(await failing(Object.assign(new Error('Command failed: lsof'), { code: 1 })).listeners(new Set([1, 2]))).toEqual([]);
    await expect(failing(Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' })).listeners(new Set([1]))).rejects.toThrow('ENOENT');
    expect(await macProbe(async () => 'p7\nn*:3000\n').listeners(new Set([7]))).toEqual([{ pid: 7, port: 3000, address: '*' }]);
  });

  it('reads the one PowerShell run on Windows', () => {
    const out = 'P 4 0 System\r\nP 900 4 bash.exe\r\nP 901 900 node.exe\r\nL 901 127.0.0.1 5173\r\nL 901 :: 5173\r\nnoise\r\n';
    expect(parseWindowsProbe(out)).toEqual({
      processes: [
        { pid: 4, ppid: 0, name: 'System' },
        { pid: 900, ppid: 4, name: 'bash.exe' },
        { pid: 901, ppid: 900, name: 'node.exe' },
      ],
      listeners: [
        { pid: 901, address: '127.0.0.1', port: 5173 },
        { pid: 901, address: '::', port: 5173 },
      ],
    });
  });

  it('knows which addresses a preview at localhost reaches', () => {
    for (const a of ['127.0.0.1', '127.0.1.1', '0.0.0.0', '::', '::1', '[::1]', '*', '::ffff:127.0.0.1']) expect(isLocalAddress(a), a).toBe(true);
    for (const a of ['192.168.1.5', '10.0.0.2', 'fe80::1']) expect(isLocalAddress(a), a).toBe(false);
  });
});

describe('finding the workspace servers', () => {
  const processes = [
    { pid: 1, ppid: 0, name: 'init' },
    { pid: 50, ppid: 1, name: 'theia-backend' },
    { pid: 51, ppid: 50, name: 'plugin-host' },
    { pid: 60, ppid: 50, name: 'bash' },
    { pid: 61, ppid: 60, name: 'npm' },
    { pid: 62, ppid: 61, name: 'node' },
    { pid: 70, ppid: 50, name: 'zsh' },
    { pid: 71, ppid: 70, name: 'python3' },
  ];
  const roots = [
    { terminalId: 1, pid: 60 },
    { terminalId: 2, pid: 70 },
  ];

  it('walks down from the terminals only', () => {
    const children = new Map<number, number[]>([
      [50, [51, 60, 70]],
      [60, [61]],
      [61, [62]],
      [70, [71]],
    ]);
    expect([...descendants(roots, children)]).toEqual([
      [60, 1],
      [61, 1],
      [62, 1],
      [70, 2],
      [71, 2],
    ]);
  });

  it('keeps local listeners of the terminals’ programs, one per port, never the editor’s own', () => {
    const listeners = [
      { pid: 62, port: 5173, address: '::1' },
      { pid: 62, port: 5173, address: '127.0.0.1' },
      { pid: 71, port: 8000, address: '0.0.0.0' },
      { pid: 71, port: 9999, address: '192.168.1.5' },
      { pid: 51, port: 6009, address: '127.0.0.1' },
      { pid: 50, port: 41000, address: '127.0.0.1' },
      { pid: 62, port: 41000, address: '127.0.0.1' },
    ];
    expect(findServers(roots, processes, listeners, new Set([41000]))).toEqual([
      { port: 5173, pid: 62, name: 'node', terminalId: 1, url: 'http://localhost:5173/' },
      { port: 8000, pid: 71, name: 'python3', terminalId: 2, url: 'http://localhost:8000/' },
    ]);
  });

  it('never lists a socket the terminals inherited from the editor server or the app', () => {
    // The app (40) holds a socket it did not mark close-on-exec; the editor server and the shells inherit it.
    const tree = [{ pid: 40, ppid: 1, name: 'electron' }, ...processes.map((p) => (p.pid === 50 ? { ...p, ppid: 40 } : p))];
    const children = new Map<number, number[]>([
      [50, [51, 60, 70]],
      [60, [61]],
      [61, [62]],
      [70, [71]],
    ]);
    const byPid = new Map(tree.map((p) => [p.pid, p]));
    expect([...ancestors(roots, byPid, descendants(roots, children))].sort((a, b) => a - b)).toEqual([40, 50]);
    const listeners = [
      { pid: 40, port: 36141, address: '127.0.0.1' },
      { pid: 50, port: 36141, address: '127.0.0.1' },
      { pid: 60, port: 36141, address: '127.0.0.1' },
      { pid: 62, port: 36141, address: '127.0.0.1' },
      { pid: 62, port: 5173, address: '127.0.0.1' },
    ];
    expect(findServers(roots, tree, listeners).map((s) => s.port)).toEqual([5173]);
  });

  it.skipIf(process.platform === 'win32')('reads a /proc tree', async () => {
    const proc = tempDir('ael-proc-');
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(proc, rel)), { recursive: true });
      fs.writeFileSync(path.join(proc, rel), text);
    };
    write('60/stat', '60 (bash) S 50 60 60 0');
    write('62/stat', '62 (node-MainThread) S 60 62 60 0');
    write('62/cmdline', '/opt/node/bin/node\0server.js\0');
    write('99/stat', '99 (other) S 1 99 99 0');
    write('net/tcp', 'header\n   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1\n');
    fs.mkdirSync(path.join(proc, '62', 'fd'), { recursive: true });
    fs.symlinkSync('socket:[111]', path.join(proc, '62', 'fd', '7'));
    fs.symlinkSync('/dev/null', path.join(proc, '62', 'fd', '0'));
    const probe = linuxProbe(proc);
    expect(await listServers([{ terminalId: 3, pid: 60 }], probe, null)).toEqual([
      { port: 5173, pid: 62, name: 'node', terminalId: 3, url: 'http://localhost:5173/' },
    ]);
  });
});

describe('on this machine', () => {
  const children: ReturnType<typeof spawn>[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
  });

  function listener(): Promise<{ child: ReturnType<typeof spawn>; port: number }> {
    const child = spawn(process.execPath, ['-e', "const s=require('net').createServer().listen(0,'127.0.0.1',()=>console.log(s.address().port));setInterval(()=>{},1000)"], {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ELECTRON_RUN_AS_NODE: '1' },
    });
    children.push(child);
    return new Promise((resolve, reject) => {
      child.stdout!.once('data', (chunk: Buffer) => resolve({ child, port: Number(chunk.toString().trim()) }));
      child.once('error', reject);
    });
  }

  it('finds the port of a program started below a terminal, and stops it', { timeout: 60_000 }, async () => {
    const { child, port } = await listener();
    const probe = probeFor(process.platform);
    const servers = await listServers([{ terminalId: 9, pid: process.pid }], probe, null);
    expect(servers).toContainEqual(expect.objectContaining({ port, pid: child.pid, terminalId: 9 }));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await stopProcess(child.pid!, systemKiller(process.platform));
    await exited;
    expect((await listServers([{ terminalId: 9, pid: process.pid }], probe, null)).map((s) => s.port)).not.toContain(port);
  });
});

describe('stopProcess', () => {
  it('asks first, then insists', async () => {
    const signals: string[] = [];
    let alive = true;
    const killer: Killer = { kill: (_pid, signal) => void signals.push(signal), alive: () => alive };
    await stopProcess(5, killer, 300, async () => {});
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    signals.length = 0;
    const polite: Killer = {
      kill: (_pid, signal) => {
        signals.push(signal);
        alive = false;
      },
      alive: () => alive,
    };
    alive = true;
    await stopProcess(5, polite, 300, async () => {});
    expect(signals).toEqual(['SIGTERM']);
  });

  it('ends the process tree with taskkill on Windows', async () => {
    const ended: number[] = [];
    await stopProcess(5, { kill: () => {}, alive: () => true, taskkill: async (pid) => void ended.push(pid) });
    expect(ended).toEqual([5]);
  });
});
