// The Workspace's coding agent (docs/desktop-app.md, "Workspace"; the engine's docs/SECURITY.md, D9).
//
// A request runs as an engine run of engine/examples/coding_agent.ael, with the open folder as
// its working folder. The engine does everything that matters for safety: the agent reaches only
// the folders the policy's [workspace] section names, and each edit (as a diff), each commit and
// each command that no allow rule covers waits for the person's approval, decided in the app
// with the presence token like any other approval.
//
// The app changes the policy for the agent only on a click (the presence grant), through
// PUT /v1/policy, and only its own [workspace] section: "Let the agent work here" adds the open
// folder, "Always allow" adds a command rule. Both keep the person's other sections as written.
//
// The conversation (which request started which run) is kept per profile and folder in
// profiles/<id>/workspace/agent.json; what the agent did is in the engine's runs.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import codingAgentSource from '../../../../engine/examples/coding_agent.ael?raw';
import { AgentTurnSchema, MAX_AGENT_TURNS, isPlainCommand, type AgentInfo, type AgentTurn } from '../../shared/workspace';

export { isPlainCommand };
import type { PresenceGrant } from '../presence';
import { writePrivate } from '../setup/fs-util';
import { tableNamed, withTables } from '../setup/policy-models';

export const CODING_AGENT_SOURCE: string = codingAgentSource;
export const CODING_AGENT_WORKFLOW = 'coding_agent';

const HISTORY_TURNS = 4;
const HISTORY_CHARS = 6000;

export class AgentError extends Error {
  constructor(
    readonly code: 'not_open' | 'not_allowed' | 'policy' | 'not_plain' | 'no_turn' | 'too_wide',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
  query?: Record<string, string>;
}

export interface AgentDeps {
  client: { request(method: 'GET' | 'POST' | 'PUT', path: string, options?: RequestOptions): Promise<unknown> };
  /** The folder open in the Workspace. */
  folder(): string | null;
  /** The profile's workspace folder (profiles/<id>/workspace), or null without a profile. */
  stateDir(): string | null;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: AgentInfo): void;
  home?: string;
  platform?: NodeJS.Platform;
}

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  workspace: z
    .looseObject({ folders: z.array(z.string()), allow: z.array(z.string()) })
    .nullish(),
});

const StateFile = z.looseObject({ version: z.literal(1), folders: z.record(z.string(), z.array(z.unknown())) });

/** The [workspace] section the app writes. */
export function workspaceSection(folders: readonly string[], allow: readonly string[]): string {
  const list = (values: readonly string[]): string[] =>
    values.length ? ['[', ...values.map((v) => `  ${JSON.stringify(v)},`), ']'] : ['[]'];
  const [fOpen, ...fRest] = list(folders);
  const [aOpen, ...aRest] = list(allow);
  return [
    '# The coding agent in the Workspace. AEL writes this section when you click "Let the agent work',
    '# here" or "Always allow"; you can change it here too. In these folders the agent may read files,',
    '# and change files, commit and run commands, each only after you approve it, except commands',
    '# that an allow rule below (or in [terminal]) covers.',
    '[workspace]',
    `folders = ${fOpen}`,
    ...fRest,
    `allow = ${aOpen}`,
    ...aRest,
  ].join('\n') + '\n';
}

export class AgentManager {
  constructor(private readonly deps: AgentDeps) {}

  async info(): Promise<AgentInfo> {
    const folder = this.deps.folder();
    const out: AgentInfo = { folder, allowed: false, rules: [], turns: folder ? this.turns(folder) : [] };
    try {
      const policy = await this.policy();
      out.rules = policy.allow;
      out.allowed = folder !== null && policy.folders.some((f) => this.same(f, folder));
    } catch (error) {
      out.problem = error instanceof Error ? error.message : String(error);
    }
    return out;
  }

  /** Starts a run of the coding agent for `request` in the open folder. */
  async send(request: string): Promise<AgentInfo> {
    const folder = this.requireFolder();
    const policy = await this.policy();
    if (!policy.folders.some((f) => this.same(f, folder))) {
      throw new AgentError('not_allowed', 'Let the agent work in this folder first.');
    }
    const history = await this.history(folder);
    const answer = z
      .looseObject({ run_id: z.string().min(1).max(200) })
      .parse(
        await this.deps.client.request('POST', '/v1/runs', {
          body: {
            source: CODING_AGENT_SOURCE,
            workflow: CODING_AGENT_WORKFLOW,
            inputs: { folder, request, history },
            mode: 'run',
            workdir: folder,
          },
        }),
      );
    const turn: AgentTurn = { id: `t${randomBytes(6).toString('hex')}`, request, runId: answer.run_id, startedAt: Date.now() };
    this.saveTurns(folder, [...this.turns(folder), turn].slice(-MAX_AGENT_TURNS));
    this.deps.log.info('agent', `run ${turn.runId} started for a request in the Workspace`);
    return this.changed();
  }

  /** Stops a request's run (the engine cancels it, and stops a running command with it). */
  async stop(turnId: string): Promise<AgentInfo> {
    const folder = this.requireFolder();
    const turn = this.turns(folder).find((t) => t.id === turnId);
    if (!turn) throw new AgentError('no_turn', 'That request is not in this conversation.');
    await this.deps.client.request('POST', `/v1/runs/${encodeURIComponent(turn.runId)}/cancel`);
    this.deps.log.info('agent', `run ${turn.runId} stopped in the Workspace`);
    return this.changed();
  }

  /** Forgets this folder's conversation (the runs stay in Runs). */
  clear(): Promise<AgentInfo> {
    const folder = this.requireFolder();
    this.saveTurns(folder, []);
    return this.changed();
  }

  /** "Let the agent work here": adds the open folder to [workspace] folders. Needs a click. */
  async allowFolder(grant: PresenceGrant): Promise<AgentInfo> {
    const folder = this.requireFolder();
    const home = path.resolve(this.deps.home ?? os.homedir());
    const resolved = path.resolve(folder);
    if (resolved === home || path.parse(resolved).root === resolved) {
      throw new AgentError('too_wide', 'The agent works in a project folder, not your whole home folder or disk. Open the project folder.');
    }
    const policy = await this.policy();
    if (!policy.folders.some((f) => this.same(f, folder))) {
      await this.write(policy, [...policy.folders, folder], policy.allow, grant);
      this.deps.log.info('agent', 'the policy now lets the coding agent work in the open folder (a click in the Workspace)');
    }
    return this.changed();
  }

  /** "Always allow": adds `command` as a rule in [workspace] allow. Needs a click. */
  async allowCommand(command: string, grant: PresenceGrant): Promise<AgentInfo> {
    const rule = command.trim().split(/[ \t]+/).join(' ');
    if (!isPlainCommand(rule)) {
      throw new AgentError('not_plain', 'Only a command of plain words can be always allowed: no quotes, operators, variables or wildcards.');
    }
    const policy = await this.policy();
    if (!policy.allow.includes(rule)) {
      await this.write(policy, policy.folders, [...policy.allow, rule], grant);
      this.deps.log.info('agent', 'the policy now allows a command without approval (a click in the Workspace)');
    }
    return this.changed();
  }

  /** The folder changed (opened, closed, another profile): the panel shows its conversation. */
  async changed(): Promise<AgentInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }

  private async policy(): Promise<{ text: string; folders: string[]; allow: string[] }> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.workspace) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new AgentError('policy', `Fix the policy first (Settings): ${problem}`);
    }
    return { text: answer.text ?? '', folders: answer.workspace.folders, allow: answer.workspace.allow };
  }

  private async write(policy: { text: string }, folders: string[], allow: string[], grant: PresenceGrant): Promise<void> {
    const { text } = withTables(policy.text, tableNamed('workspace'), workspaceSection(folders, allow));
    await this.deps.client.request('PUT', '/v1/policy', { body: { text }, presence: grant });
  }

  /** The last requests and what came of them, for the agent's context. */
  private async history(folder: string): Promise<string> {
    const lines: string[] = [];
    for (const turn of this.turns(folder).slice(-HISTORY_TURNS)) {
      let answer = 'That request did not finish.';
      try {
        const run = z
          .looseObject({ status: z.string(), outputs: z.looseObject({ summary: z.string().optional() }).nullish() })
          .parse(await this.deps.client.request('GET', `/v1/runs/${encodeURIComponent(turn.runId)}`));
        if (run.outputs?.summary) answer = run.outputs.summary;
        else if (run.status !== 'succeeded') answer = `That request ended: ${run.status}.`;
      } catch {
        // The run is gone (Reset, another engine): its request still says what was asked.
      }
      lines.push(`- The person asked: ${turn.request}\n  Result: ${answer}`);
    }
    if (lines.length === 0) return '';
    let text = `Earlier in this conversation (oldest first):\n${lines.join('\n')}`;
    if (text.length > HISTORY_CHARS) text = `${text.slice(0, HISTORY_CHARS)}\n[earlier conversation cut]`;
    return text;
  }

  private same(a: string, b: string): boolean {
    const norm = (p: string): string => {
      const expanded = p.startsWith('~') ? path.join(this.deps.home ?? os.homedir(), p.slice(1)) : p;
      let out = path.resolve(expanded);
      try {
        out = fs.realpathSync.native(out);
      } catch {
        // A folder that no longer exists compares by its path.
      }
      return (this.deps.platform ?? process.platform) === 'win32' ? out.toLowerCase() : out;
    };
    return norm(a) === norm(b);
  }

  private requireFolder(): string {
    const folder = this.deps.folder();
    if (!folder) throw new AgentError('not_open', 'Open a folder first.');
    return folder;
  }

  private file(): string | null {
    const dir = this.deps.stateDir();
    return dir ? path.join(dir, 'agent.json') : null;
  }

  private readAll(): Record<string, unknown[]> {
    const file = this.file();
    if (!file) return {};
    try {
      return StateFile.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).folders;
    } catch {
      return {};
    }
  }

  private turns(folder: string): AgentTurn[] {
    const raw = this.readAll()[folder] ?? [];
    return raw.flatMap((t) => {
      const parsed = AgentTurnSchema.safeParse(t);
      return parsed.success ? [parsed.data] : [];
    });
  }

  private saveTurns(folder: string, turns: AgentTurn[]): void {
    const file = this.file();
    if (!file) throw new AgentError('not_open', 'Sign in first.');
    const all = this.readAll();
    if (turns.length) all[folder] = turns;
    else delete all[folder];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writePrivate(file, JSON.stringify({ version: 1, folders: all }, null, 2));
  }
}
