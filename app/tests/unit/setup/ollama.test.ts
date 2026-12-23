import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { freePort, manifestPath, ollamaEnv, OllamaError, OllamaService, PullTracker, verifyManifest, type JsonFetch } from '../../../src/main/setup/ollama';
import { chunks, readLog, tempDir, tempLog } from './helpers';

const launch = (dir: string, port = 52000) => ({
  binary: path.join(dir, 'bin', 'ollama'),
  port,
  modelsDir: path.join(dir, 'models'),
  homeDir: path.join(dir, 'home'),
  cudaCache: path.join(dir, 'cuda'),
});

describe('ollamaEnv', () => {
  it("drops the person's Ollama and Electron settings and sets AEL's", () => {
    const l = launch('/data');
    const env = ollamaEnv(
      { PATH: '/usr/bin', HOME: '/home/me', OLLAMA_HOST: '0.0.0.0', OLLAMA_MODELS: '/big', OLLAMA_ORIGINS: '*', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', CUDA_CACHE_PATH: '/x', EMPTY: undefined },
      l,
      'linux',
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: l.homeDir,
      OLLAMA_HOST: '127.0.0.1:52000',
      OLLAMA_MODELS: l.modelsDir,
      OLLAMA_NO_CLOUD: '1',
      CUDA_CACHE_PATH: l.cudaCache,
    });
    expect(ollamaEnv({}, launch('C:\\d'), 'win32').USERPROFILE).toBe(launch('C:\\d').homeDir);
  });
});

describe('manifestPath and verifyManifest', () => {
  const pin = { manifest: `sha256:${'a'.repeat(64)}`, weights: `sha256:${'b'.repeat(64)}` };
  const layers = (extra: object[] = []) =>
    JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: pin.weights }, ...extra] });

  it('finds the manifest of library and namespaced models', () => {
    expect(manifestPath('/m', 'qwen3:1.7b')).toBe(path.join('/m', 'manifests', 'registry.ollama.ai', 'library', 'qwen3', '1.7b'));
    expect(manifestPath('/m', 'me/model:tag')).toBe(path.join('/m', 'manifests', 'registry.ollama.ai', 'me', 'model', 'tag'));
  });

  it("checks the registry manifest's digest that Ollama records, and the weights", () => {
    const recorded = { mediaType: 'application/vnd.docker.distribution.manifest.v2+json', digest: pin.manifest };
    expect(verifyManifest(layers([recorded]), pin)).toBe(true);
    expect(verifyManifest(layers([{ ...recorded, digest: `sha256:${'c'.repeat(64)}` }]), pin)).toBe(false);
    expect(verifyManifest(layers(), pin)).toBe(true); // older Ollama: the weights alone
    expect(verifyManifest(JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: pin.manifest }] }), pin)).toBe(false);
    expect(verifyManifest('not json', pin)).toBe(false);
  });
});

describe('PullTracker', () => {
  it('adds up the layers and passes on the status', () => {
    const t = new PullTracker();
    expect(t.feed('{"status":"pulling manifest"}')).toEqual({ status: 'pulling manifest', done: 0, total: 0 });
    t.feed('{"status":"pulling a","digest":"a","total":100,"completed":50}');
    expect(t.feed('{"status":"pulling b","digest":"b","total":300,"completed":30}')).toEqual({ status: 'pulling b', done: 80, total: 400 });
    expect(t.feed('')).toBeNull();
    expect(t.feed('garbage')).toBeNull();
    expect(() => t.feed('{"error":"pull model manifest: file does not exist"}')).toThrow(OllamaError);
  });
});

function jsonResponse(value: unknown, status = 200) {
  const text = JSON.stringify(value);
  return { ok: status < 400, status, json: async () => value, text: async () => text, body: chunks(text) };
}

describe('OllamaService', () => {
  it('pulls with progress and fails without a success line', async () => {
    const calls: { url: string; body?: string }[] = [];
    const lines = ['{"status":"pulling manifest"}\n', '{"status":"pulling x","digest":"x","total":10,"completed":5}\n{"status":"pulling x","digest":"x",', '"total":10,"completed":10}\n', '{"status":"success"}'];
    const fetch: JsonFetch = async (url, init) => {
      calls.push({ url, ...(init?.body ? { body: init.body } : {}) });
      return { ok: true, status: 200, json: async () => ({}), text: async () => '', body: chunks(...lines) };
    };
    const service = new OllamaService({ spawn: () => null as never, fetch, log: tempLog(), serverLog: tempLog(), platform: 'linux', env: {} });
    const seen: number[] = [];
    await service.pull('http://127.0.0.1:1', 'qwen3:1.7b', (p) => seen.push(p.done));
    expect(calls[0]).toEqual({ url: 'http://127.0.0.1:1/api/pull', body: '{"model":"qwen3:1.7b","stream":true}' });
    expect(seen).toContain(10);

    const unfinished: JsonFetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '', body: chunks('{"status":"pulling manifest"}\n') });
    const broken = new OllamaService({ spawn: () => null as never, fetch: unfinished, log: tempLog(), serverLog: tempLog(), platform: 'linux', env: {} });
    await expect(broken.pull('http://127.0.0.1:1', 'm:t', () => {})).rejects.toMatchObject({ code: 'pull_failed' });
  });

  it('warms a chat model by loading and unloading it, and an embedding model with one call', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const fetch: JsonFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init?.body ?? '{}') });
      return jsonResponse({});
    };
    const service = new OllamaService({ spawn: () => null as never, fetch, log: tempLog(), serverLog: tempLog(), platform: 'linux', env: {} });
    await service.warm('http://h', 'chat:1', 'chat');
    await service.warm('http://h', 'embed:1', 'embed');
    expect(calls).toEqual([
      { url: 'http://h/api/generate', body: { model: 'chat:1', prompt: '', stream: false } },
      { url: 'http://h/api/generate', body: { model: 'chat:1', prompt: '', keep_alive: 0, stream: false } },
      { url: 'http://h/api/embed', body: { model: 'embed:1', input: 'warm up', keep_alive: 0 } },
    ]);
  });

  it('reuses a server already answering on its port, and reports a missing binary', async () => {
    const dir = tempDir();
    const log = tempLog();
    const answering = new OllamaService({ spawn: () => { throw new Error('must not spawn'); }, fetch: async () => jsonResponse({ version: '0.40.25' }), log, serverLog: tempLog(), platform: 'linux', env: {} });
    expect(await answering.start(launch(dir))).toBe('http://127.0.0.1:52000');
    expect(answering.state).toBe('running');
    expect(readLog(log)).toContain('already answers on port 52000');

    const silent = new OllamaService({ spawn: () => { throw new Error('must not spawn'); }, fetch: async () => { throw new Error('ECONNREFUSED'); }, log, serverLog: tempLog(), platform: 'linux', env: {} });
    await expect(silent.start(launch(dir))).rejects.toMatchObject({ code: 'start_failed' });
    expect(silent.state).toBe('failed');
  });

  it('starts the binary with its own environment, waits until it answers, and stops it', async () => {
    const dir = tempDir();
    const l = launch(dir);
    fs.mkdirSync(path.dirname(l.binary), { recursive: true });
    fs.writeFileSync(l.binary, '');
    let up = false;
    const spawned: { command: string; args: string[]; env: Record<string, string> }[] = [];
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill(signal: string) {
        child.signalCode = signal;
        setImmediate(() => emitter.emit('exit', null, signal));
        return true;
      },
    });
    const service = new OllamaService({
      spawn: (command, args, options) => {
        spawned.push({ command, args, env: options.env as Record<string, string> });
        setTimeout(() => (up = true), 30);
        return child as unknown as ChildProcess;
      },
      fetch: async () => {
        if (!up) throw new Error('ECONNREFUSED');
        return jsonResponse({ version: '0.40.25' });
      },
      log: tempLog(),
      serverLog: tempLog(),
      platform: 'linux',
      env: { PATH: '/bin', OLLAMA_HOST: '0.0.0.0:1' },
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 10))),
    });
    await service.start(l);
    expect(spawned[0]?.args).toEqual(['serve']);
    expect(spawned[0]?.env.OLLAMA_HOST).toBe('127.0.0.1:52000');
    expect(fs.existsSync(l.modelsDir) && fs.existsSync(l.homeDir)).toBe(true);
    expect(service.state).toBe('running');
    await service.stop();
    expect(child.signalCode).toBe('SIGTERM');
    expect(service.state).toBe('stopped');
  });
});

describe('freePort', () => {
  it('gets a port from the OS', async () => {
    expect(await freePort()).toBeGreaterThan(1023);
  });
});
