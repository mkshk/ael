import { describe, expect, it } from 'vitest';
import { resolvePaths } from '../../src/main/paths';

describe('resolvePaths', () => {
  it('follows the XDG variables on Linux', () => {
    const p = resolvePaths(
      { XDG_DATA_HOME: '/x/data', XDG_CONFIG_HOME: '/x/config', XDG_CACHE_HOME: '/x/cache' },
      'linux',
      '/home/u',
    );
    expect(p).toEqual({
      dataDir: '/x/data/ael',
      settingsDir: '/x/config/ael',
      cacheDir: '/x/cache/ael',
      logsDir: '/x/data/ael/logs',
      electronDir: '/x/config/ael/electron',
      updatesCacheDir: '/x/cache/@aelapp-updater',
    });
  });

  it('uses the XDG defaults on Linux, and ignores relative XDG values', () => {
    const p = resolvePaths({ XDG_DATA_HOME: 'relative/data' }, 'linux', '/home/u');
    expect(p.dataDir).toBe('/home/u/.local/share/ael');
    expect(p.settingsDir).toBe('/home/u/.config/ael');
    expect(p.cacheDir).toBe('/home/u/.cache/ael');
    expect(p.updatesCacheDir).toBe('/home/u/.cache/@aelapp-updater');
  });

  it('uses Application Support and Caches on macOS', () => {
    const p = resolvePaths({}, 'darwin', '/Users/u');
    expect(p.dataDir).toBe('/Users/u/Library/Application Support/AEL');
    expect(p.settingsDir).toBe(p.dataDir);
    expect(p.cacheDir).toBe('/Users/u/Library/Caches/AEL');
    expect(p.electronDir).toBe('/Users/u/Library/Application Support/AEL/electron');
    expect(p.updatesCacheDir).toBe('/Users/u/Library/Caches/@aelapp-updater');
  });

  it('splits roaming settings from local data on Windows', () => {
    const p = resolvePaths(
      { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      'win32',
      'C:\\Users\\u',
    );
    expect(p.settingsDir).toBe('C:\\Users\\u\\AppData\\Roaming\\AEL');
    expect(p.dataDir).toBe('C:\\Users\\u\\AppData\\Local\\AEL');
    expect(p.cacheDir).toBe('C:\\Users\\u\\AppData\\Local\\AEL\\Cache');
    expect(p.logsDir).toBe('C:\\Users\\u\\AppData\\Local\\AEL\\logs');
    expect(p.updatesCacheDir).toBe('C:\\Users\\u\\AppData\\Local\\@aelapp-updater');
  });

  it('falls back to the profile folder on Windows without APPDATA', () => {
    const p = resolvePaths({}, 'win32', 'C:\\Users\\u');
    expect(p.dataDir).toBe('C:\\Users\\u\\AppData\\Local\\AEL');
    expect(p.settingsDir).toBe('C:\\Users\\u\\AppData\\Roaming\\AEL');
  });

  it('keeps everything under AEL_DATA_DIR when it is set', () => {
    const p = resolvePaths({ AEL_DATA_DIR: '/dev/ael/.data', XDG_CONFIG_HOME: '/x/config' }, 'linux', '/home/u');
    expect(p).toEqual({
      dataDir: '/dev/ael/.data',
      settingsDir: '/dev/ael/.data/settings',
      cacheDir: '/dev/ael/.data/cache',
      logsDir: '/dev/ael/.data/logs',
      electronDir: '/dev/ael/.data/settings/electron',
      updatesCacheDir: '/dev/ael/.data/cache/@aelapp-updater',
    });
  });
});
