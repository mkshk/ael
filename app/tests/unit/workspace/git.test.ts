import { describe, expect, it } from 'vitest';
import { detectGit, gitCandidates } from '../../../src/main/workspace/git';

function fake(present: string[], answers: Record<string, string> = {}) {
  const ran: string[] = [];
  return {
    ran,
    exists: (f: string) => present.includes(f),
    run: async (command: string, args: string[]) => {
      ran.push([command, ...args].join(' '));
      if (command in answers) return answers[command]!;
      throw new Error('not found');
    },
  };
}

describe('finding git', () => {
  it('looks on PATH first, then where installers put it', () => {
    expect(gitCandidates('linux', { PATH: '/home/u/bin:/usr/bin' })).toEqual(['/home/u/bin/git', '/usr/bin/git', '/usr/local/bin/git', '/bin/git']);
    expect(gitCandidates('win32', { Path: 'C:\\Tools', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' })).toEqual([
      'C:\\Tools\\git.exe',
      'C:\\Program Files\\Git\\cmd\\git.exe',
      'C:\\Users\\u\\AppData\\Local\\Programs\\Git\\cmd\\git.exe',
    ]);
    expect(gitCandidates('darwin', { PATH: '/usr/bin:/bin' })[0]).toBe('/usr/bin/git');
  });

  it('reports the version of the first git that runs', async () => {
    const f = fake(['/usr/bin/git'], { '/usr/bin/git': 'git version 2.50.0\n' });
    expect(await detectGit({ platform: 'linux', env: { PATH: '/usr/bin' }, ...f })).toEqual({ found: true, version: 'git version 2.50.0', path: '/usr/bin/git' });
  });

  it('on macOS, never runs the /usr/bin/git stub without the Command Line Tools (it opens an installer)', async () => {
    const without = fake(['/usr/bin/git']);
    expect(await detectGit({ platform: 'darwin', env: { PATH: '/usr/bin' }, ...without })).toEqual({ found: false, help: 'macos' });
    expect(without.ran).toEqual(['/usr/bin/xcode-select -p']);

    const brew = fake(['/opt/homebrew/bin/git', '/usr/bin/git'], { '/opt/homebrew/bin/git': 'git version 2.51.0' });
    expect(await detectGit({ platform: 'darwin', env: { PATH: '/usr/bin' }, ...brew })).toMatchObject({ found: true, path: '/opt/homebrew/bin/git' });

    const tools = fake(['/usr/bin/git'], { '/usr/bin/xcode-select': '/Library/Developer/CommandLineTools\n', '/usr/bin/git': 'git version 2.39.5 (Apple Git-154)' });
    expect(await detectGit({ platform: 'darwin', env: { PATH: '/usr/bin' }, ...tools })).toMatchObject({ found: true, version: 'git version 2.39.5 (Apple Git-154)' });
  });

  it('points Windows to Git for Windows when there is none', async () => {
    expect(await detectGit({ platform: 'win32', env: { Path: 'C:\\Windows' }, ...fake([]) })).toEqual({ found: false, help: 'windows' });
  });
});
