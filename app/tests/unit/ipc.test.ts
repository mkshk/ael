import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Invoke } from '../../src/shared/channels';
import { invokeContract } from '../../src/shared/ipc';
import { IpcRefused, registerInvokeHandlers, trustedSender, wrapInvokeHandler, type InvokeHandlers } from '../../src/main/ipc';
import { RotatingLog } from '../../src/main/log';

const dirs: string[] = [];
function tempLog(): RotatingLog {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ael-ipc-'));
  dirs.push(dir);
  return new RotatingLog(path.join(dir, 'app.log'));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const isTrusted = trustedSender(new Set(['app://ael']));
const appFrame = { url: 'app://ael/index.html', parent: null };
const sender = { id: 7, send: () => {}, isDestroyed: () => false, once: () => {} };
const from = (senderFrame: { url: string; parent: unknown } | null) => ({ senderFrame, sender });
const status = { state: 'ready' as const, restarts: 0, version: '0.7.0', irVersion: 'ael-ir/1', pid: 42 };

describe('trustedSender', () => {
  it("accepts only the main frame of the app's own origin", () => {
    expect(isTrusted(appFrame)).toBe(true);
    expect(isTrusted({ url: 'app://ael/index.html', parent: {} })).toBe(false);
    expect(isTrusted({ url: 'https://example.com/', parent: null })).toBe(false);
    expect(isTrusted({ url: 'file:///x/index.html', parent: null })).toBe(false);
    expect(isTrusted(null)).toBe(false);
    expect(isTrusted(undefined)).toBe(false);
  });
});

describe('wrapInvokeHandler', () => {
  it('runs the handler for a trusted sender with valid arguments', async () => {
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, () => status, isTrusted, tempLog());
    await expect(wrapped(from(appFrame))).resolves.toEqual(status);
  });

  it('passes the sender to the handler, before the arguments', async () => {
    let seen: unknown[] = [];
    const wrapped = wrapInvokeHandler(
      Invoke.runsGet,
      (context, runId) => {
        seen = [context.sender.id, runId];
        return { ok: false, error: { code: 'not_found', message: 'no such run' } };
      },
      isTrusted,
      tempLog(),
    );
    await expect(wrapped(from(appFrame), 'abc123')).resolves.toEqual({ ok: false, error: { code: 'not_found', message: 'no such run' } });
    expect(seen).toEqual([7, 'abc123']);
  });

  it('refuses a run id that is not one', async () => {
    const wrapped = wrapInvokeHandler(Invoke.runsGet, () => ({ ok: false, error: { code: 'x', message: 'y' } }), isTrusted, tempLog());
    await expect(wrapped(from(appFrame), '../policy')).rejects.toThrow('runs:get: invalid arguments');
    await expect(wrapped(from(appFrame), 'a'.repeat(65))).rejects.toThrow('runs:get: invalid arguments');
  });

  it('refuses a decision with unknown fields or a malformed hash', async () => {
    const wrapped = wrapInvokeHandler(Invoke.approvalsDecide, () => ({ ok: true, value: { decision: 'approved', resumed: true } }), isTrusted, tempLog());
    const decision = { runId: 'r1', node: 'flagged', decision: 'approve', argsHash: 'a'.repeat(64) };
    await expect(wrapped(from(appFrame), decision)).resolves.toMatchObject({ ok: true });
    await expect(wrapped(from(appFrame), { ...decision, presence: 'x' })).rejects.toThrow('invalid arguments');
    await expect(wrapped(from(appFrame), { ...decision, argsHash: 'nothex' })).rejects.toThrow('invalid arguments');
    await expect(wrapped(from(appFrame), { ...decision, decision: 'approve_all' })).rejects.toThrow('invalid arguments');
  });

  it('never takes a file path for an editor document, only an id', async () => {
    const ok = { ok: true as const, value: null };
    const close = wrapInvokeHandler(Invoke.editorClose, () => ok, isTrusted, tempLog());
    await expect(close(from(appFrame), 'd0123456789ab')).resolves.toEqual(ok);
    for (const bad of ['/etc/passwd', 'C:\\Users\\x\\a.ael', '../d0123456789ab', 'd0123456789ab/..']) {
      await expect(close(from(appFrame), bad)).rejects.toThrow('editor:close: invalid arguments');
    }
    const draft = wrapInvokeHandler(Invoke.editorSave, () => ok, isTrusted, tempLog());
    await expect(draft(from(appFrame), { id: 'd0123456789ab', source: 'x' })).resolves.toEqual(ok);
    await expect(draft(from(appFrame), { id: 'd0123456789ab', source: 'x', path: '/tmp/x.ael' })).rejects.toThrow('invalid arguments');
    await expect(draft(from(appFrame), { id: 'd0123456789ab', source: 'x'.repeat(1_000_001) })).rejects.toThrow('invalid arguments');
    // Open and the folder chooser take no arguments: the native dialog decides.
    const open = wrapInvokeHandler(Invoke.editorOpen, () => ok, isTrusted, tempLog());
    await expect(open(from(appFrame), '/etc/passwd')).rejects.toThrow('editor:open: invalid arguments');
  });

  it('starts runs only with known fields; a working folder comes from the document, not the page', async () => {
    const started = { ok: true as const, value: { runId: 'r1', mode: 'run' as const, workflow: 'w' } };
    const start = wrapInvokeHandler(Invoke.runsStart, () => started, isTrusted, tempLog());
    const request = { source: 'workflow w {}', workflow: 'w', inputs: { n: 1, list: ['a'], m: { k: null } }, mode: 'run' };
    await expect(start(from(appFrame), request)).resolves.toEqual(started);
    await expect(start(from(appFrame), { ...request, workdir: '/' })).rejects.toThrow('invalid arguments');
    await expect(start(from(appFrame), { ...request, mode: 'mock' })).rejects.toThrow('invalid arguments');
    await expect(start(from(appFrame), { ...request, ir: {} })).rejects.toThrow('invalid arguments');
    await expect(start(from(appFrame), { ...request, documentId: '/etc' })).rejects.toThrow('invalid arguments');
  });

  it('refuses an untrusted sender without running the handler', async () => {
    let ran = false;
    const wrapped = wrapInvokeHandler(Invoke.engineRestart, () => ((ran = true), status), isTrusted, tempLog());
    await expect(wrapped(from({ url: 'https://evil.example/', parent: null }))).rejects.toBeInstanceOf(IpcRefused);
    expect(ran).toBe(false);
  });

  it('refuses unexpected arguments without running the handler', async () => {
    let ran = false;
    const wrapped = wrapInvokeHandler(Invoke.engineRestart, () => ((ran = true), status), isTrusted, tempLog());
    await expect(wrapped(from(appFrame), { force: true })).rejects.toThrow('engine:restart: invalid arguments');
    expect(ran).toBe(false);
  });

  it('refuses every call once AEL is closing after Reset', async () => {
    let ran = false;
    let open = true;
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, () => ((ran = true), status), isTrusted, tempLog(), () => open);
    await expect(wrapped(from(appFrame))).resolves.toEqual(status);
    ran = false;
    open = false;
    await expect(wrapped(from(appFrame))).rejects.toThrow('engine:status: AEL is closing');
    expect(ran).toBe(false);
  });

  it("validates the handler's answer against the contract", async () => {
    const broken = (() => ({ state: 'exploded', restarts: 0 })) as unknown as InvokeHandlers['engine:status'];
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, broken, isTrusted, tempLog());
    await expect(wrapped(from(appFrame))).rejects.toThrow();
  });

  it('refuses answers with fields outside the contract (no token can slip through)', async () => {
    const leaky = (() => ({ ...status, token: 'x'.repeat(43) })) as unknown as InvokeHandlers['engine:status'];
    const wrapped = wrapInvokeHandler(Invoke.engineStatus, leaky, isTrusted, tempLog());
    await expect(wrapped(from(appFrame))).rejects.toThrow();
  });
});

const unavailable = { ok: false as const, error: { code: 'engine_unavailable', message: 'The engine is not running.' } };

describe('registerInvokeHandlers', () => {
  it('registers every channel of the contract', () => {
    const registered: string[] = [];
    const handlers: InvokeHandlers = {
      'app:info': () => ({
        appVersion: '0.1.0',
        electronVersion: '45.8.2',
        chromeVersion: '156',
        platform: 'linux',
        arch: 'x64',
        packaged: false,
        dataDir: '/d',
        logsDir: '/d/logs',
        notices: false,
      }),
      'app:open-logs': () => undefined,
      'app:open-data-folder': () => undefined,
      'app:open-notices': () => undefined,
      'engine:status': () => status,
      'engine:restart': () => status,
      'runs:list': () => ({ ok: true, value: [] }),
      'runs:get': () => unavailable,
      'runs:cancel': () => unavailable,
      'runs:resume': () => unavailable,
      'runs:replay': () => unavailable,
      'runs:watch': () => unavailable,
      'runs:unwatch': () => undefined,
      'approvals:list': () => ({ ok: true, value: [] }),
      'approvals:decide': () => unavailable,
      'capabilities:list': () => ({ ok: true, value: [] }),
      'capabilities:search': () => ({ ok: true, value: { mode: 'keyword', results: [] } }),
      'models:list': () => unavailable,
      'policy:get': () => unavailable,
      'runs:start': () => unavailable,
      'editor:list': () => ({ ok: true, value: [] }),
      'editor:new': () => unavailable,
      'editor:open': () => ({ ok: true, value: null }),
      'editor:read': () => unavailable,
      'editor:draft': () => unavailable,
      'editor:save': () => ({ ok: true, value: null }),
      'editor:save-as': () => ({ ok: true, value: null }),
      'editor:close': () => ({ ok: true, value: null }),
      'editor:choose-workdir': () => ({ ok: true, value: null }),
      'editor:clear-workdir': () => unavailable,
      'editor:check': () => unavailable,
      'editor:compile': () => unavailable,
      'setup:view': () => unavailable,
      'setup:proposal': () => unavailable,
      'setup:plan': () => unavailable,
      'setup:choose-models-dir': () => ({ ok: true, value: null }),
      'setup:install': () => unavailable,
      'setup:pause': () => unavailable,
      'setup:resume': () => unavailable,
      'setup:cancel': () => unavailable,
      'setup:skip': () => unavailable,
      'setup:apply-policy': () => unavailable,
      'setup:reset': () => unavailable,
      'auth:view': () => unavailable,
      'auth:send-link': () => unavailable,
      'auth:verify-code': () => unavailable,
      'auth:cancel': () => unavailable,
      'auth:check': () => unavailable,
      'auth:sign-out': () => unavailable,
      'auth:delete-account': () => unavailable,
      'auth:open-site': () => unavailable,
      'app:set-theme': () => undefined,
      'workspace:info': () => unavailable,
      'workspace:open-folder': () => ({ ok: true, value: null }),
      'workspace:open-recent': () => unavailable,
      'workspace:forget-recent': () => unavailable,
      'workspace:close': () => unavailable,
      'workspace:restart': () => unavailable,
      'workspace:place': () => undefined,
      'workspace:select': () => unavailable,
      'workspace:preview-open': () => unavailable,
      'workspace:preview-navigate': () => unavailable,
      'workspace:preview-action': () => unavailable,
      'workspace:preview-close': () => unavailable,
      'workspace:servers': () => unavailable,
      'workspace:stop-server': () => unavailable,
      'workspace:show-server-output': () => unavailable,
      'workspace:runtimes': () => unavailable,
      'workspace:install-runtime': () => unavailable,
      'workspace:cancel-runtime': () => unavailable,
      'workspace:remove-runtime': () => unavailable,
      'workspace:get-git': () => undefined,
      'workspace:agent': () => unavailable,
      'workspace:agent-send': () => unavailable,
      'workspace:agent-stop': () => unavailable,
      'workspace:agent-clear': () => unavailable,
      'workspace:agent-allow-folder': () => unavailable,
      'workspace:agent-allow-command': () => unavailable,
      'cloud:info': () => unavailable,
      'cloud:set-key': () => unavailable,
      'cloud:remove-key': () => unavailable,
      'cloud:use-role': () => unavailable,
      'search:info': () => unavailable,
      'search:set-key': () => unavailable,
      'search:remove-key': () => unavailable,
      'search:use': () => unavailable,
      'memory:view': () => unavailable,
      'memory:items': () => unavailable,
      'memory:search': () => unavailable,
      'memory:edit': () => unavailable,
      'memory:delete': () => unavailable,
      'memory:drop': () => unavailable,
      'memory:export': () => unavailable,
      'memory:add-watch': () => unavailable,
      'memory:remove-watch': () => unavailable,
      'docs:list': () => unavailable,
      'docs:create': () => unavailable,
      'docs:rename': () => unavailable,
      'docs:delete': () => unavailable,
      'docs:import': () => unavailable,
      'docs:export': () => unavailable,
      'docs:history': () => unavailable,
      'docs:undo': () => unavailable,
      'docs:update': () => unavailable,
      'docs:watch': () => unavailable,
      'docs:unwatch': () => undefined,
      'computer:info': () => unavailable,
      'computer:stop': () => unavailable,
      'computer:shot': () => unavailable,
      'computer:set-retention': () => unavailable,
      'computer:set-stop-key': () => unavailable,
      'computer:open-permission': () => unavailable,
      'computer:add-model': () => unavailable,
      'browsing:info': () => unavailable,
      'browsing:set-choice': () => unavailable,
      'browsing:clear-site': () => unavailable,
      'browsing:clear-all': () => unavailable,
      'browsing:clear-profile': () => unavailable,
      'browsing:show': () => unavailable,
      'bar:state': () => unavailable,
      'bar:take-over': () => unavailable,
      'bar:hand-back': () => unavailable,
      'bar:stop': () => unavailable,
      'bar:action': () => unavailable,
      'accounts:info': () => unavailable,
      'accounts:save': () => unavailable,
      'accounts:remove': () => unavailable,
      'accounts:sign-in': () => unavailable,
      'accounts:cancel-sign-in': () => unavailable,
      'accounts:sign-out': () => unavailable,
      'accounts:choose-folder': () => unavailable,
      'mail:settings': () => unavailable,
      'mail:unsuppress': () => unavailable,
      'integrations:info': () => unavailable,
      'api-keys:save': () => unavailable,
      'api-keys:remove': () => unavailable,
      'mcp:save': () => unavailable,
      'mcp:remove': () => unavailable,
      'mcp:effects': () => unavailable,
      'mcp:check': () => unavailable,
      'mcp:sync': () => unavailable,
      'mcp:add-from-catalog': () => unavailable,
      'mcp:choose-folder': () => unavailable,
      'mcp:sign-in': () => unavailable,
      'mcp:cancel-sign-in': () => unavailable,
      'mcp:sign-out': () => unavailable,
      'connectors:info': () => unavailable,
      'connectors:save': () => unavailable,
      'connectors:remove': () => unavailable,
      'connectors:test': () => unavailable,
      'connectors:sign-in': () => unavailable,
      'connectors:cancel-sign-in': () => unavailable,
      'connectors:open': () => unavailable,
      'automations:info': () => unavailable,
      'automations:inspect': () => unavailable,
      'automations:choose-workflow': () => unavailable,
      'automations:choose-folder': () => unavailable,
      'automations:save': () => unavailable,
      'automations:remove': () => unavailable,
      'automations:update': () => unavailable,
      'automations:run-now': () => unavailable,
      'automations:pause': () => unavailable,
      'automations:open-at-login': () => unavailable,
      'app:copy': () => undefined,
      'packs:info': () => unavailable,
      'packs:import': () => unavailable,
      'packs:inspect-built-in': () => unavailable,
      'packs:inspect-installed': () => unavailable,
      'packs:choose': () => unavailable,
      'packs:install': () => unavailable,
      'packs:remove': () => unavailable,
      'packs:trust-key': () => unavailable,
      'packs:untrust-key': () => unavailable,
      'packs:run': () => unavailable,
      'packs:test': () => unavailable,
      'tables:list': () => unavailable,
      'tables:page': () => unavailable,
      'tables:save-row': () => unavailable,
      'tables:delete-row': () => unavailable,
      'tables:drop': () => unavailable,
      'tables:export': () => unavailable,
      'tasks:info': () => unavailable,
      'tasks:create': () => unavailable,
      'tasks:request': () => unavailable,
      'tasks:edit': () => unavailable,
      'tasks:redraft': () => unavailable,
      'tasks:stop-draft': () => unavailable,
      'tasks:set-cloud': () => unavailable,
      'tasks:clarify': () => unavailable,
      'tasks:start': () => unavailable,
      'tasks:message': () => unavailable,
      'tasks:ask': () => unavailable,
      'tasks:answer': () => unavailable,
      'tasks:credential': () => unavailable,
      'tasks:pause': () => unavailable,
      'tasks:continue': () => unavailable,
      'tasks:stop': () => unavailable,
      'tasks:processes': () => unavailable,
      'tasks:process-output': () => unavailable,
      'tasks:process-stop': () => unavailable,
      'tasks:open-local': () => unavailable,
      'tasks:pick-files': () => unavailable,
      'tasks:pick-folder': () => unavailable,
      'tasks:offer': () => unavailable,
      'tasks:remove': () => unavailable,
      'tasks:clear': () => unavailable,
      'tools:plan': () => unavailable,
      'tools:save': () => unavailable,
      'tools:versions': () => unavailable,
      'tools:version': () => unavailable,
      'tools:restore': () => unavailable,
      'linkedin:info': () => unavailable,
      'linkedin:set-client': () => unavailable,
      'linkedin:sign-in': () => unavailable,
      'linkedin:cancel-sign-in': () => unavailable,
      'linkedin:sign-out': () => unavailable,
      'modules:info': () => unavailable,
      'modules:install': () => unavailable,
      'modules:remove': () => unavailable,
      'modules:cancel': () => unavailable,
      'modules:stop': () => unavailable,
      'modules:open-licence': () => unavailable,
      'updates:info': () => unavailable,
      'updates:check': () => unavailable,
      'updates:set-automatic': () => unavailable,
      'updates:download': () => unavailable,
      'updates:install': () => unavailable,
      'updates:open-release': () => unavailable,
      'backups:info': () => unavailable,
      'backups:now': () => unavailable,
      'backups:export': () => unavailable,
      'backups:inspect': () => unavailable,
      'backups:choose': () => unavailable,
      'backups:restore': () => unavailable,
      'backups:open-folder': () => unavailable,
    };
    registerInvokeHandlers({ handle: (channel: string) => void registered.push(channel) }, handlers, isTrusted, tempLog());
    expect(registered.sort()).toEqual(Object.keys(invokeContract).sort());
  });
});
