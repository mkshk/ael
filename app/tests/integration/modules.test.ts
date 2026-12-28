// Real module installs, for CI (the "modules" job) and for a developer who asks for it: the app's own
// installer (ModulesManager) against the real engine (`ael serve`), with real downloads. For each module
// it installs it with the models below, runs an AEL workflow that uses it, installs it again (nothing may
// be downloaded twice), and removes it.
//
//   AEL_MODULES_TEST=1 pnpm exec vitest run -c vitest.integration.config.mts tests/integration/modules.test.ts
//
// - AEL_MODULES: which modules, in order (default: voice, speech, and ocr on Linux). `comfyui` makes a
//   picture and a two-second clip from it: on a GPU that takes minutes; ask before running it (GBs).
// - AEL_MODULES_DATA: a data folder to install into and keep (the dev box's .data, whose models are
//   already downloaded); by default a temporary folder, deleted afterwards. The engine runs on its own
//   profile there (modules-test), so the person's own profile and policy are left alone.
// - AEL_ENGINE_PYTHON: the Python with the engine (default: the checkout's .venv).
//
// Downloads (default modules, CPU): Voice 0.4 GB, Speech with whisper-small 0.6 GB, OCR 0.15 GB, plus
// Python and uv for modules (0.05 GB).
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineClient } from '../../src/main/engine/client';
import { ModulesManager } from '../../src/main/modules/manager';
import { extract } from '../../src/main/setup/archive';
import { runtimeCatalog, targetOf } from '../../src/main/setup/catalog';
import { download, freeBytes, type DownloadRequest, type FetchLike } from '../../src/main/setup/download';
import type { ModulesInfo } from '../../src/shared/modules';

const enabled = process.env.AEL_MODULES_TEST === '1';
const repo = path.resolve(__dirname, '..', '..', '..');
const catalogDir = path.join(repo, 'modules');
const keep = !!process.env.AEL_MODULES_DATA;
const dataDir = keep ? path.resolve(process.env.AEL_MODULES_DATA!) : fs.mkdtempSync(path.join(os.tmpdir(), 'ael-modules-'));
const profile = 'modules-test';
const work = path.join(dataDir, 'profiles', profile, 'work');
const wanted = (process.env.AEL_MODULES ?? ['voice', 'speech', ...(process.platform === 'linux' ? ['ocr'] : [])].join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

interface Scenario {
  models: string[];
  source: string;
  inputs?: Record<string, unknown>;
  before?(): void;
  check(outputs: Record<string, unknown>): void;
  timeoutMs: number;
}

const SCENARIOS: Record<string, Scenario> = {
  voice: {
    models: ['kokoro-82m'],
    source: `workflow say {
  permissions { filesystem.write: ["out"] }
  step said {
    use media.speak
    text: "Hello from AEL. This is a test of the voice module."
    path: "out/hello.wav"
    overwrite: true
  }
  output { speech = said }
}
`,
    check: () => {
      const wav = fs.readFileSync(path.join(work, 'out', 'hello.wav'));
      expect(wav.subarray(0, 4).toString('latin1')).toBe('RIFF');
      expect(wav.length).toBeGreaterThan(20_000);
    },
    timeoutMs: 5 * 60_000,
  },
  speech: {
    models: [process.env.AEL_SPEECH_MODEL ?? 'whisper-small'],
    // the voice module's sentence, read back (the voice scenario runs first); else the bundled sample
    source: `workflow hear {
  permissions { filesystem.read: ["out"] }
  step heard {
    use media.transcribe
    audio: "out/hello.wav"
  }
  output { transcript = heard }
}
`,
    before: () => {
      if (!fs.existsSync(path.join(work, 'out', 'hello.wav'))) throw new Error('the speech scenario reads the voice scenario\'s out/hello.wav: run voice first');
    },
    check: (outputs) => {
      const transcript = outputs.transcript as { text: string; language: string };
      expect(transcript.text.toLowerCase()).toContain('hello');
      expect(transcript.language).toBe('en');
    },
    timeoutMs: 10 * 60_000,
  },
  ocr: {
    models: [],
    source: `workflow read_scan {
  permissions { filesystem.read: ["in"] }
  step read {
    use document.extract_text
    path: "in/scan.png"
  }
  output { text = read }
}
`,
    before: () => {
      fs.mkdirSync(path.join(work, 'in'), { recursive: true });
      fs.copyFileSync(path.join(repo, 'engine', 'tests', 'fixtures', 'ocr', 'scan.png'), path.join(work, 'in', 'scan.png'));
    },
    check: (outputs) => {
      expect((outputs.text as { content: string }).content).toContain('Invoice 4417 from Lisbon Tiles');
    },
    timeoutMs: 5 * 60_000,
  },
  // language servers for the code tools (decision 0023): a type error only a type checker sees
  'typescript-lsp': {
    models: [],
    source: `workflow check_ts {
  permissions { workspace.read: ["in/web"] }
  step checked { use code.diagnostics path: "in/web/app.ts" }
  output { result = checked }
}
`,
    before: () => {
      fs.mkdirSync(path.join(work, 'in', 'web'), { recursive: true });
      fs.writeFileSync(path.join(work, 'in', 'web', 'app.ts'), 'const count: number = "three";\nexport { count };\n');
    },
    check: (outputs) => {
      const result = outputs.result as { source: string; errors: number; diagnostics: { line: number; message: string; source: string }[] };
      expect(result.source).toBe('language server');
      expect(result.errors).toBeGreaterThanOrEqual(1);
      expect(result.diagnostics[0]).toMatchObject({ line: 1 });
      expect(result.diagnostics[0]!.message).toMatch(/not assignable/);
    },
    timeoutMs: 5 * 60_000,
  },
  'python-lsp': {
    models: [],
    source: `workflow check_py {
  permissions { workspace.read: ["in/py"] }
  step checked { use code.diagnostics path: "in/py/app.py" }
  output { result = checked }
}
`,
    before: () => {
      fs.mkdirSync(path.join(work, 'in', 'py'), { recursive: true });
      fs.writeFileSync(path.join(work, 'in', 'py', 'app.py'), 'count: int = "three"\n');
    },
    check: (outputs) => {
      const result = outputs.result as { source: string; errors: number; diagnostics: { line: number; message: string }[] };
      expect(result.source).toBe('language server');
      expect(result.errors).toBeGreaterThanOrEqual(1);
      expect(result.diagnostics[0]!.message).toMatch(/not assignable/);
    },
    timeoutMs: 5 * 60_000,
  },
  comfyui: {
    models: ['z-image-turbo', 'wan22-5b'],
    source: `workflow picture_to_clip {
  permissions { filesystem.read: ["out"], filesystem.write: ["out"] }
  step picture {
    use image.generate
    prompt: "A red fox reading a book under a lamp, cozy watercolor illustration"
    path: "out/fox.png"
    seed: 42
    overwrite: true
  }
  step clip {
    use video.from_image
    image: picture.path
    prompt: "The fox turns a page of the book and its tail sways gently, the lamp light flickers softly"
    path: "out/fox.mp4"
    seconds: 2
    seed: 42
    overwrite: true
  }
  output { picture = picture, clip = clip }
}
`,
    check: (outputs) => {
      const png = fs.readFileSync(path.join(work, 'out', 'fox.png'));
      expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
      const mp4 = fs.readFileSync(path.join(work, 'out', 'fox.mp4'));
      expect(mp4.subarray(4, 8).toString('latin1')).toBe('ftyp');
      expect((outputs.clip as { frames: number }).frames).toBe(49);
    },
    timeoutMs: 60 * 60_000,
  },
};

/** The profile's policy: the test's own folders only. */
const POLICY = `[permissions]
"filesystem.read" = ["./work/in", "./work/out"]
"filesystem.write" = ["./work/out"]
"workspace.read" = ["./work/in"]
`;

let engine: ChildProcess | null = null;
let client: EngineClient;
let manager: ModulesManager;
const downloads: string[] = [];
let latest: ModulesInfo | null = null;

function enginePython(): string {
  if (process.env.AEL_ENGINE_PYTHON) return process.env.AEL_ENGINE_PYTHON;
  return process.platform === 'win32' ? path.join(repo, '.venv', 'Scripts', 'python.exe') : path.join(repo, '.venv', 'bin', 'python');
}

async function startEngine(): Promise<void> {
  const profileDir = path.join(dataDir, 'profiles', profile);
  fs.mkdirSync(path.join(profileDir, 'work', 'out'), { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'ael.toml'), POLICY);
  const tokenFile = path.join(dataDir, `.${profile}-tokens.json`);
  fs.rmSync(tokenFile, { force: true });
  const env: Record<string, string> = { ...(process.env as Record<string, string>), AEL_MODULES_DIR: catalogDir, AEL_DATA_DIR: dataDir, PYTHONUNBUFFERED: '1' };
  if (wanted.includes('ocr')) env.AEL_OCR = 'module';
  const child = spawn(enginePython(), ['-m', 'ael', 'serve', '--data-dir', dataDir, '--profile', profile, '--token-file', tokenFile], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  engine = child;
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`[engine] ${chunk.toString('utf8')}`));
  const ready = await new Promise<{ url: string }>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('the engine did not start within 60 s')), 60_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((l) => l.includes('"ready"'));
      if (line) {
        clearTimeout(timer);
        resolve(JSON.parse(line) as { url: string });
      }
    });
    child.once('exit', (code) => reject(new Error(`the engine exited (${code})`)));
  });
  const tokens = JSON.parse(fs.readFileSync(tokenFile, 'utf8')) as { app: string; presence: string };
  client = new EngineClient({ endpoint: () => ({ url: ready.url, appToken: tokens.app, presenceToken: tokens.presence }), fetch: (url, init) => fetch(url, init), timeoutMs: 120_000 });
}

function until(id: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let lastMessage = '';
    const tick = (): void => {
      const info = latest;
      const job = info?.jobs.find((j) => j.id === id);
      if (job && job.message !== lastMessage) {
        lastMessage = job.message;
        process.stdout.write(`[modules] ${id}: ${job.phase}: ${job.message}\n`);
      }
      if (info && !job && info.available) {
        const failure = info.failures[id];
        return failure ? reject(new Error(`${id}: ${failure}`)) : resolve();
      }
      if (Date.now() - started > timeoutMs) return reject(new Error(`${id} did not finish within ${timeoutMs / 1000} s`));
      setTimeout(tick, 500);
    };
    setTimeout(tick, 500);
  });
}

async function runWorkflow(source: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const started = (await client.request('POST', '/v1/runs', { body: { source, mode: 'run' } })) as { run_id: string };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = (await client.request('GET', `/v1/runs/${started.run_id}`)) as { run: { status: string; outputs?: Record<string, unknown>; error?: unknown }; nodes: unknown[] };
    if (['succeeded', 'failed', 'cancelled'].includes(detail.run.status)) {
      if (detail.run.status !== 'succeeded') throw new Error(`the run ${detail.run.status}: ${JSON.stringify(detail.run.error ?? detail.nodes).slice(0, 2000)}`);
      return detail.run.outputs ?? {};
    }
    if (Date.now() > deadline) throw new Error(`the run did not finish within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe.skipIf(!enabled)('modules, for real', () => {
  beforeAll(async () => {
    await startEngine();
    const fetchFn: FetchLike = (url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>;
    manager = new ModulesManager({
      dataDir,
      catalogDir,
      platform: process.platform,
      target: targetOf(process.platform, process.arch),
      runtimes: runtimeCatalog.workspace,
      client,
      download: (request: DownloadRequest) => {
        downloads.push(request.url);
        return download(request, fetchFn);
      },
      extract: (archive, format, dest, options) => extract(archive, format, dest, options),
      freeBytes,
      emit: (info) => {
        latest = info;
      },
      log: { info: (_a, m) => process.stdout.write(`[modules] ${m}\n`), warn: (_a, m) => process.stdout.write(`[modules] warning: ${m}\n`) },
    });
    latest = await manager.info(true);
  }, 120_000);

  afterAll(async () => {
    engine?.kill();
    if (!keep) fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    else fs.rmSync(path.join(dataDir, 'profiles', profile), { recursive: true, force: true });
  });

  for (const id of wanted) {
    const scenario = SCENARIOS[id];
    if (!scenario) throw new Error(`no scenario for the module ${id}`);
    it(`installs ${id}, runs a workflow with it, installs it again without downloading, and removes it`, async () => {
      const info = await manager.info();
      const module = info.modules.find((m) => m.id === id);
      expect(module, `${id} is in the catalogue`).toBeTruthy();
      expect(module!.fit.state, module!.fit.reasons.join('; ')).not.toBe('unsupported');

      manager.install({ id, models: scenario.models, acceptLicences: [] });
      await until(id, scenario.timeoutMs);
      latest = await manager.info();
      const installed = latest.modules.find((m) => m.id === id)!.installed;
      expect(installed?.models).toEqual(scenario.models);

      scenario.before?.();
      const outputs = await runWorkflow(scenario.source, scenario.timeoutMs);
      scenario.check(outputs);

      // Again: everything is there, so nothing is downloaded.
      downloads.length = 0;
      manager.install({ id, models: scenario.models, acceptLicences: [] });
      await until(id, 5 * 60_000);
      expect(downloads).toEqual([]);

      if (!keep) {
        manager.remove(id);
        await until(id, 2 * 60_000);
        expect(fs.existsSync(path.join(dataDir, 'modules', id))).toBe(false);
        expect((await manager.info()).modules.find((m) => m.id === id)!.installed).toBeNull();
      }
    }, scenario.timeoutMs * 2 + 10 * 60_000);
  }
});
