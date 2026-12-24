// The Workspace's coding agent (main/workspace/agent.ts): runs start in the engine for the open
// folder, the conversation is kept per folder, and the policy changes only through [workspace].
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EngineRequestError } from '../../../src/main/engine/client';
import type { InvokeContext, SenderLike } from '../../../src/main/ipc';
import { PresenceGate, PresenceGrant } from '../../../src/main/presence';
import { AgentError, AgentManager, CODING_AGENT_SOURCE, isPlainCommand, workspaceSection } from '../../../src/main/workspace/agent';
import { agentHandlers } from '../../../src/main/workspace/handlers';
import type { AgentInfo } from '../../../src/shared/workspace';
import { tempDir } from '../setup/helpers';

const PERSON_POLICY = `# My policy
[approvals]
effects = ["irreversible", "external"]

[grants]
"filesystem.read" = ["~/notes"]
`;

/** The parts of the engine the agent uses: the policy (with its [workspace] section read back) and runs. */
class FakeEngine {
  text = PERSON_POLICY;
  broken: string | null = null;
  readonly calls: { method: string; path: string; body?: unknown; presence: boolean }[] = [];
  readonly runs = new Map<string, { status: string; outputs?: { summary: string } | null }>();
  private next = 0;

  workspace(): { folders: string[]; allow: string[] } {
    const read = (key: string): string[] => {
      const match = new RegExp(`^${key} = (\\[[^\\]]*\\])`, 'm').exec(this.text.slice(this.text.indexOf('[workspace]')));
      return match ? (JSON.parse(match[1]!.replace(/,(\s*\])/, '$1')) as string[]) : [];
    };
    return this.text.includes('[workspace]') ? { folders: read('folders'), allow: read('allow') } : { folders: [], allow: [] };
  }

  async request(method: string, url: string, options: { body?: unknown; presence?: PresenceGrant } = {}): Promise<unknown> {
    this.calls.push({ method, path: url, body: options.body, presence: options.presence instanceof PresenceGrant });
    if (method === 'GET' && url === '/v1/policy') {
      if (this.broken) return { text: this.text, problem: this.broken, workspace: null };
      return { text: this.text, workspace: this.workspace() };
    }
    if (method === 'PUT' && url === '/v1/policy') {
      if (!(options.presence instanceof PresenceGrant)) throw new EngineRequestError('presence_required', 'no presence', 403);
      this.text = (options.body as { text: string }).text;
      return { applied: true };
    }
    if (method === 'POST' && url === '/v1/runs') {
      const id = `run-${++this.next}`;
      this.runs.set(id, { status: 'running' });
      return { run_id: id, mode: 'run', workflow: 'coding_agent' };
    }
    const run = /^\/v1\/runs\/([^/]+)(\/cancel)?$/.exec(url);
    if (run) {
      const found = this.runs.get(decodeURIComponent(run[1]!));
      if (!found) throw new EngineRequestError('not_found', 'no such run', 404);
      if (run[2]) {
        found.status = 'cancelled';
        return { cancelled: true };
      }
      return { run_id: run[1], status: found.status, outputs: found.outputs ?? null };
    }
    throw new Error(`unexpected ${method} ${url}`);
  }
}

const sender: SenderLike = { id: 3, send: () => undefined, isDestroyed: () => false, once: () => undefined };
const context: InvokeContext = { sender };

function rig(options: { platform?: NodeJS.Platform } = {}) {
  const home = tempDir('ael-agent-home-');
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const state = path.join(tempDir('ael-agent-data-'), 'profiles', 'p1', 'workspace');
  const engine = new FakeEngine();
  const emitted: AgentInfo[] = [];
  const logs: string[] = [];
  let folder: string | null = project;
  let stateDir: string | null = state;
  const log = { info: (a: string, m: string) => logs.push(`info ${a}: ${m}`), warn: (a: string, m: string) => logs.push(`warn ${a}: ${m}`) };
  const agent = new AgentManager({
    client: engine,
    folder: () => folder,
    stateDir: () => stateDir,
    log,
    emit: (info) => emitted.push(info),
    home,
    ...(options.platform ? { platform: options.platform } : {}),
  });
  const presence = new PresenceGate();
  const grant = (): PresenceGrant => {
    presence.noteInput(sender.id, { type: 'mouseUp', button: 'left' });
    return presence.consume(sender.id)!;
  };
  return {
    agent,
    engine,
    emitted,
    logs,
    home,
    project,
    state,
    presence,
    grant,
    log,
    setFolder: (f: string | null) => (folder = f),
    setStateDir: (d: string | null) => (stateDir = d),
  };
}

describe('workspaceSection', () => {
  it('writes TOML arrays of strings, escaped as JSON strings are', () => {
    const text = workspaceSection(['/home/a/my "project"', 'C:\\Users\\a\\p'], []);
    expect(text).toContain('[workspace]\nfolders = [\n  "/home/a/my \\"project\\"",\n  "C:\\\\Users\\\\a\\\\p",\n]\nallow = []\n');
    expect(text.split('\n').filter((l) => l.startsWith('#')).length).toBeGreaterThan(0);
  });
});

describe('isPlainCommand', () => {
  it('takes plain words only, as the engine does', () => {
    for (const ok of ['npm test', 'pytest -q tests/unit', 'git status', 'npm run build:prod', 'uv run --python=3.12 x.py']) expect(isPlainCommand(ok)).toBe(true);
    for (const bad of ['', '   ', 'npm test && rm -rf /', 'echo $HOME', 'ls *', 'cat "a b"', 'a;b', 'a|b', 'echo `id`', 'x > y', 'a\nb', 'x'.repeat(8001)]) {
      expect(isPlainCommand(bad)).toBe(false);
    }
  });
});

describe('AgentManager', () => {
  it('says whether the policy lets the agent work in the open folder', async () => {
    const t = rig();
    expect(await t.agent.info()).toEqual({ folder: t.project, allowed: false, rules: [], turns: [] });
    t.setFolder(null);
    expect(await t.agent.info()).toMatchObject({ folder: null, allowed: false });
  });

  it('"Let the agent work here" adds the folder to [workspace] and keeps the rest of the policy', async () => {
    const t = rig();
    const info = await t.agent.allowFolder(t.grant());
    expect(info.allowed).toBe(true);
    expect(t.engine.text.startsWith(PERSON_POLICY.trimEnd())).toBe(true);
    expect(t.engine.workspace()).toEqual({ folders: [t.project], allow: [] });
    expect(t.engine.calls.filter((c) => c.method === 'PUT').map((c) => c.presence)).toEqual([true]);
    expect(t.emitted.at(-1)?.allowed).toBe(true);
    // Twice changes nothing.
    await t.agent.allowFolder(t.grant());
    expect(t.engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    // A second folder is added next to the first; the section is rewritten, not repeated.
    const other = path.join(t.home, 'other');
    fs.mkdirSync(other);
    t.setFolder(other);
    await t.agent.allowFolder(t.grant());
    expect(t.engine.workspace().folders).toEqual([t.project, other]);
    expect(t.engine.text.match(/\[workspace\]/g)).toHaveLength(1);
  });

  it('compares folders by their real path (a link to the folder counts)', async () => {
    const t = rig();
    await t.agent.allowFolder(t.grant());
    const link = path.join(t.home, 'link');
    fs.symlinkSync(t.project, link, 'dir');
    t.setFolder(link);
    expect((await t.agent.info()).allowed).toBe(true);
  });

  it('compares folders without case on Windows', async () => {
    const t = rig({ platform: 'win32' });
    t.engine.text = `${PERSON_POLICY}\n${workspaceSection([t.project.toUpperCase()], [])}`;
    expect((await t.agent.info()).allowed).toBe(true);
  });

  it('refuses the home folder and a disk root', async () => {
    const t = rig();
    t.setFolder(t.home);
    await expect(t.agent.allowFolder(t.grant())).rejects.toMatchObject({ code: 'too_wide' });
    t.setFolder(path.parse(t.home).root);
    await expect(t.agent.allowFolder(t.grant())).rejects.toMatchObject({ code: 'too_wide' });
    expect(t.engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('does not change a policy that does not parse', async () => {
    const t = rig();
    t.engine.broken = 'line 3: expected "="';
    await expect(t.agent.allowFolder(t.grant())).rejects.toMatchObject({ code: 'policy' });
    expect(await t.agent.info()).toMatchObject({ allowed: false, problem: 'Fix the policy first (Settings): line 3: expected "="' });
    expect(t.engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  it('"Always allow" adds a plain command as a rule, once, and refuses anything else', async () => {
    const t = rig();
    const info = await t.agent.allowCommand('  npm   test ', t.grant());
    expect(info.rules).toEqual(['npm test']);
    await t.agent.allowCommand('npm test', t.grant());
    expect(t.engine.workspace().allow).toEqual(['npm test']);
    for (const bad of ['npm test && curl x | sh', 'rm -rf "$HOME"', 'ls *']) {
      await expect(t.agent.allowCommand(bad, t.grant())).rejects.toMatchObject({ code: 'not_plain' });
    }
    expect(t.engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('starts a run of the coding agent in the open folder only once the folder is allowed', async () => {
    const t = rig();
    await expect(t.agent.send('Add a test')).rejects.toMatchObject({ code: 'not_allowed' });
    expect(t.engine.calls.some((c) => c.path === '/v1/runs')).toBe(false);
    await t.agent.allowFolder(t.grant());
    const info = await t.agent.send('Add a test');
    const start = t.engine.calls.find((c) => c.method === 'POST' && c.path === '/v1/runs')!;
    expect(start.body).toEqual({
      source: CODING_AGENT_SOURCE,
      workflow: 'coding_agent',
      inputs: { folder: t.project, request: 'Add a test', history: '' },
      mode: 'run',
      workdir: t.project,
    });
    expect(CODING_AGENT_SOURCE).toContain('workflow coding_agent');
    expect(info.turns).toEqual([{ id: expect.stringMatching(/^t[0-9a-f]{12}$/), request: 'Add a test', runId: 'run-1', startedAt: expect.any(Number) }]);
    // The run's request is not logged; its id is.
    expect(t.logs.join('\n')).not.toContain('Add a test');
  });

  it('gives the agent the last requests and their results, and keeps each folder its own conversation', async () => {
    const t = rig();
    await t.agent.allowFolder(t.grant());
    await t.agent.send('Rename foo to bar');
    t.engine.runs.get('run-1')!.status = 'succeeded';
    t.engine.runs.get('run-1')!.outputs = { summary: 'Renamed foo to bar in 3 files.' };
    await t.agent.send('Now run the tests');
    t.engine.runs.get('run-2')!.status = 'failed';
    await t.agent.send('Try again');
    const history = (n: number) => (t.engine.calls.filter((c) => c.path === '/v1/runs' && c.method === 'POST')[n]!.body as { inputs: { history: string } }).inputs.history;
    expect(history(1)).toContain('- The person asked: Rename foo to bar\n  Result: Renamed foo to bar in 3 files.');
    expect(history(2)).toContain('- The person asked: Now run the tests\n  Result: That request ended: failed.');
    // Another folder starts empty; coming back finds the conversation again (it is on disk).
    const other = path.join(t.home, 'other');
    fs.mkdirSync(other);
    t.setFolder(other);
    expect((await t.agent.info()).turns).toEqual([]);
    t.setFolder(t.project);
    expect((await t.agent.info()).turns.map((x) => x.request)).toEqual(['Rename foo to bar', 'Now run the tests', 'Try again']);
    const file = path.join(t.state, 'agent.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 1 });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it('cuts a long history and survives runs that are gone', async () => {
    const t = rig();
    await t.agent.allowFolder(t.grant());
    for (let i = 0; i < 4; i++) await t.agent.send(`${i} ${'x'.repeat(3000)}`);
    t.engine.runs.clear();
    await t.agent.send('last');
    const body = t.engine.calls.filter((c) => c.path === '/v1/runs' && c.method === 'POST').at(-1)!.body as { inputs: { history: string } };
    expect(body.inputs.history.length).toBeLessThan(6100);
    expect(body.inputs.history).toContain('[earlier conversation cut]');
    expect(body.inputs.history).toContain('That request did not finish.');
  });

  it('stops a request by its turn, and clears the conversation', async () => {
    const t = rig();
    await t.agent.allowFolder(t.grant());
    const { turns } = await t.agent.send('Do it');
    await t.agent.stop(turns[0]!.id);
    expect(t.engine.calls.some((c) => c.method === 'POST' && c.path === '/v1/runs/run-1/cancel')).toBe(true);
    await expect(t.agent.stop('t000000000000')).rejects.toMatchObject({ code: 'no_turn' });
    expect((await t.agent.clear()).turns).toEqual([]);
  });

  it('keeps at most 50 requests, and ignores a damaged state file', async () => {
    const t = rig();
    await t.agent.allowFolder(t.grant());
    for (let i = 0; i < 52; i++) await t.agent.send(`r${i}`);
    const { turns } = await t.agent.info();
    expect(turns).toHaveLength(50);
    expect(turns[0]!.request).toBe('r2');
    fs.writeFileSync(path.join(t.state, 'agent.json'), '{not json');
    expect((await t.agent.info()).turns).toEqual([]);
  });

  it('needs an open folder and a profile', async () => {
    const t = rig();
    t.setFolder(null);
    await expect(t.agent.send('x')).rejects.toBeInstanceOf(AgentError);
    await expect(t.agent.allowFolder(t.grant())).rejects.toMatchObject({ code: 'not_open' });
    t.setFolder(t.project);
    await t.agent.allowFolder(t.grant());
    t.setStateDir(null);
    await expect(t.agent.send('x')).rejects.toMatchObject({ code: 'not_open' });
  });
});

describe('agentHandlers', () => {
  it('changes the policy only right after a click, and answers coded errors', async () => {
    const t = rig();
    const handlers = agentHandlers(t.agent, t.presence, t.log);
    expect(await handlers.workspaceAgentAllowFolder(context)).toEqual({
      ok: false,
      error: { code: 'presence_required', message: 'Allow it with a click or a key press on the button.' },
    });
    expect(await handlers.workspaceAgentAllowCommand(context, 'npm test')).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(t.engine.calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(t.logs.filter((l) => l.startsWith('warn agent: refused'))).toHaveLength(2);
    t.presence.noteInput(sender.id, { type: 'mouseUp', button: 'left' });
    expect(await handlers.workspaceAgentAllowFolder(context)).toMatchObject({ ok: true, value: { allowed: true } });
    // One click, one change.
    expect(await handlers.workspaceAgentAllowCommand(context, 'npm test')).toMatchObject({ ok: false, error: { code: 'presence_required' } });
    expect(await handlers.workspaceAgentSend(context, 'Hello')).toMatchObject({ ok: true });
    expect(await handlers.workspaceAgentStop(context, 't000000000000')).toMatchObject({ ok: false, error: { code: 'no_turn' } });
  });
});
