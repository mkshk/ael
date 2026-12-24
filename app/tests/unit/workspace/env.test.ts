import { describe, expect, it } from 'vitest';
import { editorEnv } from '../../../src/main/workspace/env';

describe('the editor server environment (an allowlist)', () => {
  const base = {
    PATH: '/usr/bin',
    HOME: '/home/u',
    SHELL: '/bin/zsh',
    LANG: 'en_GB.UTF-8',
    LC_ALL: 'en_GB.UTF-8',
    XDG_RUNTIME_DIR: '/run/user/1000',
    SSH_AUTH_SOCK: '/tmp/agent',
    DISPLAY: ':0',
    https_proxy: 'http://proxy:3128',
    // Never passed on:
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--require=/evil.js',
    AEL_ENGINE_COMMAND: '["python"]',
    AEL_DATA_DIR: '/d',
    AEL_SUPABASE_URL: 'https://x.supabase.co',
    OPENAI_API_KEY: 'sk-secret',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    GITHUB_TOKEN: 'ghp_secret',
    LD_PRELOAD: '/evil.so',
    DYLD_INSERT_LIBRARIES: '/evil.dylib',
  };

  it('passes what a shell and the person’s tools need, and nothing of the app’s', () => {
    const env = editorEnv(base, { platform: 'linux', appRoot: '/app/editor', configDir: '/d/profiles/default/workspace/theia' });
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      SHELL: '/bin/zsh',
      LANG: 'en_GB.UTF-8',
      LC_ALL: 'en_GB.UTF-8',
      XDG_RUNTIME_DIR: '/run/user/1000',
      SSH_AUTH_SOCK: '/tmp/agent',
      DISPLAY: ':0',
      https_proxy: 'http://proxy:3128',
      THEIA_APP_PROJECT_PATH: '/app/editor',
      THEIA_CONFIG_DIR: '/d/profiles/default/workspace/theia',
    });
  });

  it('puts the managed runtimes in front of PATH and tells the editor which they are', () => {
    const env = editorEnv(base, { platform: 'linux', appRoot: '/a', configDir: '/c', pathPrefix: ['/d/runtimes/node/bin', '/d/runtimes/uv'] });
    expect(env.PATH).toBe('/d/runtimes/node/bin:/d/runtimes/uv:/usr/bin');
    expect(env.AEL_WORKSPACE_PATH_PREFIX).toBe('/d/runtimes/node/bin:/d/runtimes/uv');
  });

  it('on Windows, matches names without case and keeps their spelling', () => {
    const env = editorEnv(
      { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', ComSpec: 'cmd.exe', OPENAI_API_KEY: 'x', 'ProgramFiles(x86)': 'C:\\P86' },
      { platform: 'win32', appRoot: 'C:\\app', configDir: 'C:\\c', pathPrefix: ['C:\\rt'] },
    );
    expect(env).toEqual({
      Path: 'C:\\rt;C:\\Windows',
      SystemRoot: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\u',
      ComSpec: 'cmd.exe',
      'ProgramFiles(x86)': 'C:\\P86',
      AEL_WORKSPACE_PATH_PREFIX: 'C:\\rt',
      THEIA_APP_PROJECT_PATH: 'C:\\app',
      THEIA_CONFIG_DIR: 'C:\\c',
    });
  });
});
