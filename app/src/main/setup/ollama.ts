// The app-managed Ollama (plan, M3): a private port on 127.0.0.1, models in the data folder,
// started and stopped with the app. Or, if the person prefers, an Ollama they already run.
//
// The managed server gets its own environment, not the app's: OLLAMA_* variables the person
// set for their own Ollama must not leak in. From the dev Ollama (plan, M0c findings):
// - HOME (USERPROFILE on Windows) points into the data folder, where Ollama writes its key;
// - OLLAMA_NO_CLOUD=1 turns off Ollama's cloud models and web search;
// - CUDA_CACHE_PATH keeps the compiled GPU kernels in the data folder too.
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ServiceState } from '../../shared/setup';
import type { RotatingLog } from '../log';

export interface OllamaLaunch {
  binary: string;
  port: number;
  modelsDir: string;
  homeDir: string;
  cudaCache: string;
}

export type JsonFetch = (url: string, init?: { method?: string; body?: string; signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  body: AsyncIterable<Uint8Array> | null;
}>;

export interface PullProgress {
  status: string;
  done: number;
  total: number;
}

export class OllamaError extends Error {
  override name = 'OllamaError';
  constructor(
    readonly code: 'not_running' | 'start_failed' | 'pull_failed' | 'aborted' | 'warm_failed' | 'unverified',
    message: string,
  ) {
    super(message);
  }
}

/** The managed server's environment: the app's, minus anything Ollama or Electron would read. */
export function ollamaEnv(base: Record<string, string | undefined>, launch: OllamaLaunch, platform: NodeJS.Platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (key.startsWith('OLLAMA_') || key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS' || key === 'CUDA_CACHE_PATH') continue;
    env[key] = value;
  }
  env.OLLAMA_HOST = `127.0.0.1:${launch.port}`;
  env.OLLAMA_MODELS = launch.modelsDir;
  env.OLLAMA_NO_CLOUD = '1';
  env.CUDA_CACHE_PATH = launch.cudaCache;
  env.HOME = launch.homeDir;
  if (platform === 'win32') env.USERPROFILE = launch.homeDir;
  return env;
}

/** A free TCP port on 127.0.0.1, from the OS. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

/** Where Ollama keeps the manifest of `library/name:tag` under OLLAMA_MODELS. */
export function manifestPath(modelsDir: string, ref: string): string {
  const [name = '', tag = 'latest'] = ref.split(':');
  const parts = name.includes('/') ? name.split('/') : ['library', name];
  return path.join(modelsDir, 'manifests', 'registry.ollama.ai', ...parts, tag);
}

const MANIFEST_LAYER = 'application/vnd.docker.distribution.manifest.v2+json';

/**
 * Checks a pulled model against the catalog: Ollama records the registry manifest's digest as
 * an extra layer of the manifest it stores; older servers don't, so then the weights' layer
 * digest must match. Ollama itself checked every blob's SHA-256 while pulling.
 */
export function verifyManifest(text: string, pinned: { manifest: string; weights: string }): boolean {
  let manifest: { layers?: Array<{ mediaType?: string; digest?: string }> };
  try {
    manifest = JSON.parse(text) as typeof manifest;
  } catch {
    return false;
  }
  const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
  const recorded = layers.find((l) => l.mediaType === MANIFEST_LAYER);
  if (recorded) return recorded.digest === pinned.manifest && layers.some((l) => l.digest === pinned.weights);
  return layers.some((l) => typeof l.mediaType === 'string' && l.mediaType.endsWith('.image.model') && l.digest === pinned.weights);
}

/** Parses Ollama's streamed pull progress (one JSON object per line) into totals. */
export class PullTracker {
  private readonly layers = new Map<string, { total: number; completed: number }>();
  status = 'starting';

  feed(line: string): PullProgress | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let event: { status?: string; digest?: string; total?: number; completed?: number; error?: string };
    try {
      event = JSON.parse(trimmed) as typeof event;
    } catch {
      return null;
    }
    if (event.error) throw new OllamaError('pull_failed', event.error);
    if (event.status) this.status = event.status;
    if (event.digest && typeof event.total === 'number') {
      this.layers.set(event.digest, { total: event.total, completed: event.completed ?? 0 });
    }
    let done = 0;
    let total = 0;
    for (const layer of this.layers.values()) {
      done += layer.completed;
      total += layer.total;
    }
    return { status: this.status, done, total };
  }
}

export interface OllamaDeps {
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  fetch: JsonFetch;
  log: RotatingLog;
  /** Ollama's own output. */
  serverLog: RotatingLog;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
}

export class OllamaService {
  private child: ChildProcess | null = null;
  private stateValue: ServiceState = 'stopped';
  private error: string | null = null;
  private url: string | null = null;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: OllamaDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get state(): ServiceState {
    return this.stateValue;
  }

  get lastError(): string | null {
    return this.error;
  }

  /** The version a server reports, or null if none answers. */
  async version(url: string, timeoutMs = 2_000): Promise<string | null> {
    try {
      const response = await this.deps.fetch(`${url}/api/version`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) return null;
      const data = (await response.json()) as { version?: unknown };
      return typeof data.version === 'string' ? data.version : null;
    } catch {
      return null;
    }
  }

  async models(url: string): Promise<string[]> {
    const response = await this.deps.fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new OllamaError('not_running', `Ollama at ${url} answered ${response.status}`);
    const data = (await response.json()) as { models?: Array<{ name?: unknown }> };
    return (data.models ?? []).map((m) => m.name).filter((n): n is string => typeof n === 'string');
  }

  /** Starts the managed server and waits until it answers. Reuses one already on its port. */
  async start(launch: OllamaLaunch, timeoutMs = 60_000): Promise<string> {
    const url = `http://127.0.0.1:${launch.port}`;
    if (this.child && this.stateValue === 'running') return url;
    this.url = url;
    this.error = null;
    if (await this.version(url, 1_000)) {
      // A server from an earlier session that did not stop (the app was killed): use it.
      this.deps.log.warn('ollama', `an Ollama already answers on port ${launch.port}; using it`);
      this.stateValue = 'running';
      return url;
    }
    if (!fs.existsSync(launch.binary)) {
      this.stateValue = 'failed';
      this.error = `Ollama is not installed at ${launch.binary}`;
      throw new OllamaError('start_failed', this.error);
    }
    for (const dir of [launch.modelsDir, launch.homeDir, launch.cudaCache]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.stateValue = 'starting';
    this.deps.log.info('ollama', `starting ${launch.binary} serve on 127.0.0.1:${launch.port}, models in ${launch.modelsDir}`);
    const child = this.deps.spawn(launch.binary, ['serve'], {
      env: ollamaEnv(this.deps.env, launch, this.deps.platform),
      cwd: launch.homeDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    const pipe = (stream: NodeJS.ReadableStream | null): void => {
      stream?.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) if (line.trim()) this.deps.serverLog.info('ollama', line);
      });
    };
    pipe(child.stdout);
    pipe(child.stderr);
    let exited = false;
    child.once('exit', (code, signal) => {
      exited = true;
      if (this.child === child) this.child = null;
      if (this.stateValue !== 'stopped') {
        this.stateValue = 'failed';
        this.error = `Ollama stopped unexpectedly (${signal ?? `exit ${code}`}); see ollama.log`;
        this.deps.log.warn('ollama', this.error);
      }
    });
    child.once('error', (error) => {
      exited = true;
      this.stateValue = 'failed';
      this.error = `could not start Ollama: ${error.message}`;
    });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exited) throw new OllamaError('start_failed', this.error ?? 'Ollama exited while starting; see ollama.log');
      const version = await this.version(url, 1_000);
      if (version) {
        this.stateValue = 'running';
        this.deps.log.info('ollama', `Ollama ${version} is running at ${url}`);
        return url;
      }
      await this.sleep(250);
    }
    await this.stop();
    this.stateValue = 'failed';
    this.error = `Ollama did not answer within ${Math.round(timeoutMs / 1000)} s; see ollama.log`;
    throw new OllamaError('start_failed', this.error);
  }

  /** Stops the managed server: SIGTERM, then SIGKILL after a grace period. */
  async stop(graceMs = 5_000): Promise<void> {
    const child = this.child;
    this.stateValue = 'stopped';
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      return;
    }
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await exited;
    clearTimeout(timer);
    this.child = null;
    this.deps.log.info('ollama', 'Ollama stopped');
  }

  /** Pulls a model, reporting progress; an aborted pull keeps its partial blobs for next time. */
  async pull(url: string, model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    let response;
    try {
      response = await this.deps.fetch(`${url}/api/pull`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: true }),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw new OllamaError('aborted', 'paused');
      throw new OllamaError('not_running', `could not reach Ollama at ${url}: ${String(error)}`);
    }
    if (!response.ok || !response.body) {
      throw new OllamaError('pull_failed', `Ollama could not pull ${model}: ${(await response.text().catch(() => '')).slice(0, 300) || response.status}`);
    }
    const tracker = new PullTracker();
    const decoder = new TextDecoder();
    let buffer = '';
    let success = false;
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const progress = tracker.feed(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (progress) {
            onProgress(progress);
            if (progress.status === 'success') success = true;
          }
        }
      }
      const last = tracker.feed(buffer);
      if (last?.status === 'success') success = true;
    } catch (error) {
      if (signal?.aborted) throw new OllamaError('aborted', 'paused');
      if (error instanceof OllamaError) throw error;
      throw new OllamaError('pull_failed', `the pull of ${model} broke off: ${String(error)}`);
    }
    if (!success) throw new OllamaError('pull_failed', `Ollama did not finish pulling ${model}`);
  }

  /**
   * Loads a model once and unloads it, so its first real use is not the slow one (the first
   * load on a fresh machine compiles GPU kernels: about 95 s for a 9B model on an RTX 3070).
   */
  async warm(url: string, model: string, kind: 'chat' | 'embed', signal?: AbortSignal): Promise<void> {
    const call = async (endpoint: string, body: Record<string, unknown>): Promise<void> => {
      let response;
      try {
        response = await this.deps.fetch(`${url}${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]) : AbortSignal.timeout(15 * 60_000),
        });
      } catch (error) {
        if (signal?.aborted) throw new OllamaError('aborted', 'paused');
        throw new OllamaError('warm_failed', `could not load ${model}: ${String(error)}`);
      }
      if (!response.ok) throw new OllamaError('warm_failed', `Ollama could not load ${model}: ${(await response.text().catch(() => '')).slice(0, 300)}`);
      await response.text();
    };
    if (kind === 'embed') {
      await call('/api/embed', { model, input: 'warm up', keep_alive: 0 });
      return;
    }
    // An empty prompt loads the model; with keep_alive 0 it unloads it again (Ollama API docs).
    await call('/api/generate', { model, prompt: '', stream: false });
    await call('/api/generate', { model, prompt: '', keep_alive: 0, stream: false });
  }
}
