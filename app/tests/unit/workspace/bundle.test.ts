import { describe, expect, it } from 'vitest';
import { EditorSetupError, resolveEditorBundle } from '../../../src/main/workspace/bundle';

const manifest = JSON.stringify({ schema: 'ael-editor-bundle/1', target: 'linux-x64', theia: '1.78.1', node: '24.24.0' });

function files(present: Record<string, string>) {
  return { exists: (f: string) => f in present, readFile: (f: string) => present[f] ?? '' };
}

describe('resolveEditorBundle', () => {
  it('runs the packaged app’s own bundle, on its own Node.js', () => {
    const fs = files({ '/r/editor/EDITOR.json': manifest, '/r/editor/node/node': '', '/r/editor/lib/backend/main.js': '' });
    expect(resolveEditorBundle({ packaged: true, resourcesPath: '/r', appPath: '/r/app.asar', env: { AEL_EDITOR_DIR: '/elsewhere' }, platform: 'linux', ...fs })).toEqual({
      node: '/r/editor/node/node',
      root: '/r/editor',
      main: '/r/editor/lib/backend/main.js',
      plugins: '/r/editor/plugins',
      source: 'bundle',
    });
  });

  it('says what is wrong with a missing or damaged bundle', () => {
    const opts = { packaged: true, resourcesPath: '/r', appPath: '/a', env: {}, platform: 'linux' as const };
    expect(() => resolveEditorBundle({ ...opts, ...files({}) })).toThrow(EditorSetupError);
    expect(() => resolveEditorBundle({ ...opts, ...files({ '/r/editor/EDITOR.json': '{' }) })).toThrow(/damaged/);
    expect(() => resolveEditorBundle({ ...opts, ...files({ '/r/editor/EDITOR.json': manifest, '/r/editor/lib/backend/main.js': '' }) })).toThrow(/node\/node is missing/);
  });

  it('in development, runs the checkout’s editor on the node on PATH, or an override', () => {
    const dev = { packaged: false, resourcesPath: '/r', appPath: '/repo/app', platform: 'linux' as const };
    expect(resolveEditorBundle({ ...dev, env: {}, ...files({ '/repo/editor/workspace/lib/backend/main.js': '' }) })).toMatchObject({
      node: 'node',
      root: '/repo/editor/workspace',
      source: 'dev-checkout',
    });
    expect(() => resolveEditorBundle({ ...dev, env: {}, ...files({}) })).toThrow(/pnpm build/);
    const bundle = files({ '/b/EDITOR.json': manifest, '/b/lib/backend/main.js': '', '/b/node/node': '' });
    expect(resolveEditorBundle({ ...dev, env: { AEL_EDITOR_DIR: '/b' }, ...bundle })).toMatchObject({ node: '/b/node/node', source: 'override' });
    expect(resolveEditorBundle({ ...dev, env: { AEL_EDITOR_DIR: '/b', AEL_EDITOR_NODE: '/n/node' }, ...bundle })).toMatchObject({ node: '/n/node' });
  });

  it('uses node.exe on Windows', () => {
    const fs = files({ 'C:\\r\\editor\\EDITOR.json': manifest, 'C:\\r\\editor\\node\\node.exe': '', 'C:\\r\\editor\\lib\\backend\\main.js': '' });
    expect(resolveEditorBundle({ packaged: true, resourcesPath: 'C:\\r', appPath: 'C:\\a', env: {}, platform: 'win32', ...fs }).node).toBe('C:\\r\\editor\\node\\node.exe');
  });
});
