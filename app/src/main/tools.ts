// Saved tools (docs/decisions/0015, item 13): "Save as a tool" on a plan card, and the Tools screen's
// versions. /v1/tools/plan shows the version a save would get first; nothing is saved without the click.
import { z } from 'zod';
import type { ToolPlan, ToolSave, ToolVersion, ToolVersions } from '../shared/assistant';
import type { Diagnostic } from '../shared/editor';
import type { IpcResult } from '../shared/ipc';
import type { PlanRef } from '../shared/tasks';
import { EngineRequestError } from './engine/client';
import { toDiagnostics } from './engine/views';
import type { InvokeContext } from './ipc';

export interface ToolsDeps {
  client: { request(method: 'GET' | 'POST', path: string, options?: { body?: unknown; timeoutMs?: number }): Promise<unknown> };
  log: { info(area: string, message: string): void };
  /** The plan a tool was saved from, so its card says so (main/tasks.ts). */
  saved(from: PlanRef, name: string): void;
}

export class ToolsClient {
  constructor(private readonly deps: ToolsDeps) {}

  private ui(save: ToolSave): Record<string, string> | undefined {
    const ui: Record<string, string> = {};
    if (save.title) ui.display_name = save.title;
    if (save.summary) ui.summary = save.summary;
    return Object.keys(ui).length ? ui : undefined;
  }

  async plan(save: ToolSave): Promise<ToolPlan> {
    const answer = z
      .looseObject({ name: z.string(), version: z.string(), previous: z.string().nullish(), change: z.enum(['new', 'given', 'major', 'minor', 'patch', 'same']) })
      .parse(await this.deps.client.request('POST', '/v1/tools/plan', { body: { name: save.name, source: save.source, ...(this.ui(save) ? { ui: this.ui(save) } : {}) } }));
    return { name: answer.name, version: answer.version, previous: answer.previous ?? null, change: answer.change };
  }

  async save(save: ToolSave, from?: PlanRef): Promise<{ name: string; version: string; warnings: Diagnostic[] }> {
    const answer = z
      .looseObject({ name: z.string(), version: z.string(), warnings: z.array(z.unknown()).default([]) })
      .parse(await this.deps.client.request('POST', '/v1/tools', { body: { name: save.name, source: save.source, ...(this.ui(save) ? { ui: this.ui(save) } : {}) }, timeoutMs: 60_000 }));
    this.deps.log.info('tools', `saved the tool ${answer.name} ${answer.version}`);
    if (from) this.deps.saved(from, answer.name);
    let warnings: Diagnostic[] = [];
    try {
      warnings = toDiagnostics(answer.warnings);
    } catch {
      // warnings are only shown
    }
    return { name: answer.name, version: answer.version, warnings };
  }

  async versions(name: string): Promise<ToolVersions> {
    const answer = z
      .looseObject({ name: z.string(), versions: z.array(z.looseObject({ version: z.string(), updated: z.string().nullish(), current: z.boolean().default(false) })) })
      .parse(await this.deps.client.request('GET', `/v1/tools/${name}/versions`));
    return { name: answer.name, versions: answer.versions.map((v) => ({ version: v.version, updated: v.updated ?? null, current: v.current })) };
  }

  async version(name: string, version: string): Promise<ToolVersion> {
    const answer = z.looseObject({ name: z.string(), version: z.string(), source: z.string(), updated: z.string().nullish() }).parse(await this.deps.client.request('GET', `/v1/tools/${name}/versions/${version}`));
    return { name: answer.name, version: answer.version, source: answer.source, updated: answer.updated ?? null };
  }

  async restore(name: string, version: string): Promise<{ name: string; version: string }> {
    const answer = z.looseObject({ name: z.string(), version: z.string() }).parse(await this.deps.client.request('POST', `/v1/tools/${name}/restore`, { body: { version }, timeoutMs: 60_000 }));
    this.deps.log.info('tools', `brought back version ${version} of the tool ${name} as ${answer.version}`);
    return { name: answer.name, version: answer.version };
  }
}

async function guard<T>(work: () => Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof EngineRequestError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

export function toolsHandlers(tools: ToolsClient) {
  return {
    toolsPlan: (_: InvokeContext, save: ToolSave) => guard(() => tools.plan(save)),
    toolsSave: (_: InvokeContext, request: { tool: ToolSave; from?: PlanRef }) => guard(() => tools.save(request.tool, request.from)),
    toolsVersions: (_: InvokeContext, name: string) => guard(() => tools.versions(name)),
    toolsVersion: (_: InvokeContext, request: { name: string; version: string }) => guard(() => tools.version(request.name, request.version)),
    toolsRestore: (_: InvokeContext, request: { name: string; version: string }) => guard(() => tools.restore(request.name, request.version)),
  };
}
