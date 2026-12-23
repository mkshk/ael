// Is git on this machine? The editor's git extension and terminals use the person's own git; AEL
// installs none (on Windows the Workspace links to Git for Windows instead).
//
// The app may have been started from the Dock or Finder, with a bare PATH, so the usual install
// places are looked at too. On macOS, /usr/bin/git is only a stub until the Command Line Tools
// are installed, and running it then opens Apple's installer dialog: it is run only when
// `xcode-select -p` says the tools are there.
import fs from 'node:fs';
import path from 'node:path';
import type { GitInfo } from '../../shared/workspace';
import { run as defaultRun, type Run } from './servers';

export interface GitProbeDeps {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  exists?: (file: string) => boolean;
  run?: Run;
}

/** Where to look for git, in order: PATH, then the usual install places. */
export function gitCandidates(platform: NodeJS.Platform, env: Record<string, string | undefined>): string[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const exe = platform === 'win32' ? 'git.exe' : 'git';
  const pathValue = platform === 'win32' ? (Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] ?? '') : (env.PATH ?? '');
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && p.join(env.LOCALAPPDATA, 'Programs')]) {
      if (base) dirs.push(p.join(base, 'Git', 'cmd'));
    }
  } else if (platform === 'darwin') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin');
  } else {
    dirs.push('/usr/bin', '/usr/local/bin', '/bin');
  }
  return [...new Set(dirs.map((d) => p.join(d, exe)))];
}

export async function detectGit(deps: GitProbeDeps): Promise<GitInfo> {
  const exists = deps.exists ?? ((f: string) => fs.existsSync(f));
  const exec = deps.run ?? defaultRun;
  const help = deps.platform === 'win32' ? 'windows' : deps.platform === 'darwin' ? 'macos' : 'linux';
  let toolsChecked: boolean | null = null;
  for (const candidate of gitCandidates(deps.platform, deps.env)) {
    if (!exists(candidate)) continue;
    if (deps.platform === 'darwin' && candidate === '/usr/bin/git') {
      if (toolsChecked === null) {
        try {
          await exec('/usr/bin/xcode-select', ['-p'], 5_000);
          toolsChecked = true;
        } catch {
          toolsChecked = false;
        }
      }
      if (!toolsChecked) continue;
    }
    try {
      const out = (await exec(candidate, ['--version'], 5_000)).trim();
      if (/^git version \S+/.test(out)) return { found: true, version: out.slice(0, 200), path: candidate };
    } catch {
      // Not a working git: try the next.
    }
  }
  return { found: false, help };
}
