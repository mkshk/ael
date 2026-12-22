import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineSetupError, resolveEngineCommand, type ResolveOptions } from '../../src/main/engine/command';

const manifest = (entry: string[]) =>
  JSON.stringify({ name: 'ael-engine', version: '0.7.0', target: 'linux-x64', entry });

function options(overrides: Partial<ResolveOptions> & { files?: Record<string, string> }): ResolveOptions {
  const files = overrides.files ?? {};
  return {
    packaged: false,
    resourcesPath: '/opt/AEL/resources',
    appPath: '/src/ael/app',
    env: {},
    platform: 'linux',
    exists: (file) => file in files,
    readFile: (file) => {
      const text = files[file];
      if (text === undefined) throw new Error('missing');
      return text;
    },
    ...overrides,
  };
}

describe('resolveEngineCommand: packaged', () => {
  it("runs the bundle's entry from resources/engine", () => {
    const files = { '/opt/AEL/resources/engine/BUNDLE.json': manifest(['python/bin/python3', '-I', '-B', '-m', 'ael']) };
    expect(resolveEngineCommand(options({ packaged: true, files }))).toEqual({
      command: '/opt/AEL/resources/engine/python/bin/python3',
      args: ['-I', '-B', '-m', 'ael'],
      source: 'bundle',
    });
  });

  it('uses Windows paths on Windows', () => {
    const files = { 'C:\\AEL\\resources\\engine\\BUNDLE.json': manifest(['python/python.exe', '-I', '-B', '-m', 'ael']) };
    const result = resolveEngineCommand(options({ packaged: true, platform: 'win32', resourcesPath: 'C:\\AEL\\resources', files }));
    expect(result.command).toBe(path.win32.join('C:\\AEL\\resources\\engine', 'python', 'python.exe'));
  });

  it('ignores AEL_ENGINE_COMMAND: a packaged app runs only its own engine', () => {
    const files = { '/opt/AEL/resources/engine/BUNDLE.json': manifest(['python/bin/python3', '-m', 'ael']) };
    const result = resolveEngineCommand(options({ packaged: true, files, env: { AEL_ENGINE_COMMAND: '["/tmp/evil"]' } }));
    expect(result.source).toBe('bundle');
  });

  it('explains a missing or damaged bundle', () => {
    expect(() => resolveEngineCommand(options({ packaged: true }))).toThrow(EngineSetupError);
    const bad = { '/opt/AEL/resources/engine/BUNDLE.json': '{"entry": []}' };
    expect(() => resolveEngineCommand(options({ packaged: true, files: bad }))).toThrow(/damaged/);
  });

  it('refuses an entry that leaves the engine folder', () => {
    for (const entry of ['../../bin/sh', '/bin/sh']) {
      const files = { '/opt/AEL/resources/engine/BUNDLE.json': manifest([entry]) };
      expect(() => resolveEngineCommand(options({ packaged: true, files })), entry).toThrow(/leaves/);
    }
  });
});

describe('resolveEngineCommand: development', () => {
  it('uses AEL_ENGINE_COMMAND when set', () => {
    const result = resolveEngineCommand(options({ env: { AEL_ENGINE_COMMAND: '["python", "-m", "ael"]' } }));
    expect(result).toEqual({ command: 'python', args: ['-m', 'ael'], source: 'override' });
  });

  it('explains a malformed AEL_ENGINE_COMMAND', () => {
    for (const value of ['python -m ael', '[]', '[1]', '{"a": 1}']) {
      expect(() => resolveEngineCommand(options({ env: { AEL_ENGINE_COMMAND: value } })), value).toThrow(/JSON array/);
    }
  });

  it("falls back to the checkout's .venv", () => {
    const files = { '/src/ael/.venv/bin/python': '' };
    expect(resolveEngineCommand(options({ files }))).toEqual({
      command: '/src/ael/.venv/bin/python',
      args: ['-m', 'ael'],
      source: 'dev-venv',
    });
  });

  it('uses Scripts\\python.exe on Windows', () => {
    const files = { 'C:\\src\\ael\\.venv\\Scripts\\python.exe': '' };
    const result = resolveEngineCommand(options({ platform: 'win32', appPath: 'C:\\src\\ael\\app', files }));
    expect(result.command).toBe('C:\\src\\ael\\.venv\\Scripts\\python.exe');
  });

  it('says how to fix a missing .venv', () => {
    expect(() => resolveEngineCommand(options({}))).toThrow(/bootstrap-dev\.sh/);
  });
});
