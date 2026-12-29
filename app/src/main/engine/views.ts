// Turns the engine's JSON (engine/docs/SERVE.md, IR.md) into the view models in
// ../../shared/views.ts. Input schemas are loose (the engine may add fields); the output is
// strict and validated again at the IPC boundary. Anything malformed becomes a
// `bad_response` error instead of reaching the renderer half-formed.
import { z } from 'zod';
import { printExpr, printType } from '../../shared/expr';
import {
  EffectSchema,
  effects,
  type Approval,
  type Capability,
  type Effect,
  type GraphNode,
  type Models,
  type NodeRow,
  type NodeState,
  type Policy,
  type Question,
  type ReplayReport,
  type RunDetail,
  type RunMessage,
  type RunError,
  type RunStatus,
  type RunSummary,
  type ToolSearch,
  type WorkflowGraph,
  runStatuses,
} from '../../shared/views';
import type { CheckResult, CompileResult, Diagnostic, PlanStep, RunnableWorkflow, StartedRun } from '../../shared/editor';
import { inputKind } from '../../shared/inputs';
import { EngineRequestError } from './client';

function parse<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.join('.')}` : '';
    throw new EngineRequestError('bad_response', `The engine sent ${what} the app does not understand${where}.`);
  }
  return result.data;
}

const str = z.string();
const optStr = z.string().nullish();

const RawError = z.looseObject({ type: z.string().nullish(), message: z.string().nullish(), step: z.string().nullish() }).nullish();

function runError(raw: z.infer<typeof RawError>): RunError | undefined {
  if (!raw || (!raw.type && !raw.message)) return undefined;
  const error: RunError = { type: raw.type ?? 'Error', message: raw.message ?? '' };
  if (raw.step) error.step = raw.step;
  return error;
}

function effect(value: unknown): Effect | undefined {
  return typeof value === 'string' && (effects as readonly string[]).includes(value) ? (value as Effect) : undefined;
}

function runStatus(value: string): RunStatus {
  return (runStatuses as readonly string[]).includes(value) ? (value as RunStatus) : 'failed';
}

const NODE_STATES: Record<string, NodeState> = {
  PENDING: 'pending',
  RUNNING: 'running',
  WAITING_FOR_APPROVAL: 'waiting',
  WAITING_FOR_ANSWER: 'waiting',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  SKIPPED: 'skipped',
  CANCELLED: 'cancelled',
};

// ---------------------------------------------------------------- runs

const RawRun = z.looseObject({
  run_id: str,
  workflow: str,
  status: str,
  mode: optStr,
  parent_run_id: optStr,
  created_at: str,
  updated_at: str,
  error: RawError,
  launch_mode: optStr,
  creator: optStr,
  active: z.boolean().nullish(),
  pending_approvals: z.number().int().nullish(),
});

function runSummary(raw: z.infer<typeof RawRun>, extra: { mode?: string | null; creator?: string | null; active?: boolean; pending?: number } = {}): RunSummary {
  const summary: RunSummary = {
    id: raw.run_id,
    workflow: raw.workflow,
    status: runStatus(raw.status),
    mode: raw.launch_mode ?? extra.mode ?? raw.mode ?? 'run',
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    active: raw.active ?? extra.active ?? false,
    pendingApprovals: raw.pending_approvals ?? extra.pending ?? 0,
  };
  const creator = raw.creator ?? extra.creator;
  if (creator) summary.creator = creator;
  if (raw.parent_run_id) summary.parentRunId = raw.parent_run_id;
  const error = runError(raw.error);
  if (error) summary.error = error;
  return summary;
}

export function toRunList(body: unknown): RunSummary[] {
  const parsed = parse(z.looseObject({ runs: z.array(RawRun) }), body, 'a run list');
  return parsed.runs.map((run) => runSummary(run));
}

const RawApproval = z.looseObject({
  run_id: str,
  path: str,
  capability: str,
  effect: str,
  args: z.record(z.string(), z.unknown()).nullish(),
  args_hash: str,
  reason: optStr,
  status: str,
  requested_at: str,
  preview: z.unknown().optional(),
});

/** A diff preview (workspace.edit) as the engine stored it; anything else is not shown. */
const RawDiffPreview = z.looseObject({
  kind: z.literal('diff'),
  path: z.string().max(4096),
  created: z.boolean(),
  diff: z.string(),
  truncated: z.boolean().optional(),
});

const short = (max: number) => z.string().nullish().transform((v) => (v ? v.slice(0, max) : null));
const RawBox = z.tuple([z.number(), z.number(), z.number(), z.number()]);

/** A computer-use action's preview (engine ael.computer.Resolved.preview); unknown fields are dropped. */
const RawComputerPreview = z.looseObject({
  action: z.enum(['click', 'type', 'key', 'scroll', 'observe', 'look', 'open', 'clipboard_read', 'clipboard_write']),
  app: z.looseObject({ app: short(300), name: short(300), title: short(300) }).nullish(),
  element: z.looseObject({ role: short(40), name: short(300) }).nullish(),
  irreversible: short(500),
  unknown_focus: z.boolean().nullish(),
  via: short(20),
  description: short(300),
  text: z.string().max(2000).nullish(),
  keys: z.array(z.string().max(20)).max(5).nullish(),
  button: short(10),
  count: z.number().int().nullish(),
  dy: z.number().int().nullish(),
  dx: z.number().int().nullish(),
  question: short(2000),
  characters: z.number().int().nonnegative().nullish(),
  shot: z.looseObject({ id: z.string().regex(/^[0-9a-f]{24}$/), box: RawBox }).nullish(),
});

const RawSessionPreview = z.looseObject({
  session: z.looseObject({ apps: z.array(z.string().max(300)).max(100), minutes: z.number().int().positive(), first: short(200) }),
});

/** A browser step's preview (engine capabilities/impl/browser.py, _preview and fill_preview). */
const RawBrowserElement = z.looseObject({
  role: short(60),
  tag: short(40),
  name: short(500),
  href: short(2000),
  form: z.looseObject({ method: short(16), action: short(2000) }).nullish(),
});
const RawBrowserPreview = z.looseObject({
  kind: z.literal('browser'),
  action: z.string().max(40),
  site: short(260),
  url: short(2000),
  title: short(500),
  element: RawBrowserElement.nullish(),
  risk: short(500),
  text: short(20_000),
  submit: z.boolean().nullish(),
  values: z.array(z.string().max(500)).max(50).nullish(),
  checked: z.boolean().nullish(),
  keys: z.array(z.string().max(40)).max(10).nullish(),
  files: z.array(z.string().max(4096)).max(10).nullish(),
  path: short(4096),
  fields: z.array(z.looseObject({ value: z.string().max(20_000), element: RawBrowserElement.nullish() })).max(30).nullish(),
});

function browserElement(e: z.infer<typeof RawBrowserElement> | null | undefined): string | null {
  if (!e) return null;
  const what = e.role ?? e.tag ?? 'element';
  return e.name ? `${what} '${e.name}'` : what;
}

const addresses = z.array(z.string().max(2000)).max(100);
/** mail.send's preview (engine capabilities/impl/personal.py, send_preview). */
const RawMailPreview = z.looseObject({
  kind: z.literal('mail'),
  account: z.string().max(40),
  from: z.string().max(400),
  to: addresses,
  cc: addresses,
  bcc: addresses,
  subject: z.string().max(400),
  text: z.string().max(110_000),
  marketing: z.boolean(),
  reply: z.boolean().nullish(),
  recipients: z.number().int(),
  left_today: z.number().int(),
  daily_limit: z.number().int(),
});

const text = (max: number) => z.string().max(max);
/** A coding command's preview (engine capabilities/impl/terminal.py command_preview, with ael.code.rule's changes). */
const RawCommandPreview = z.looseObject({
  kind: z.literal('command'),
  command: text(20_000),
  cwd: text(4096),
  where: text(300),
  rule: short(2000),
  keys: z
    .array(z.looseObject({ name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/), env: z.string().regex(/^[A-Z_][A-Z0-9_]{1,63}$/) }))
    .max(8)
    .nullish(),
  keeps_running: z.boolean().nullish(),
  changes: z
    .looseObject({
      projects: z.array(text(4096)).max(50),
      files: z
        .array(
          z.looseObject({
            path: text(4096),
            status: z.enum(['added', 'modified', 'deleted']),
            binary: z.boolean().nullish(),
            too_large: z.boolean().nullish(),
            diff_cut: z.boolean().nullish(),
            link: z.boolean().nullish(),
          }),
        )
        .max(10_000),
      diff: z.string().max(450_000),
      truncated: z.boolean(),
      complete: z.boolean(),
    })
    .nullish(),
});

const RawNewProjectPreview = z.looseObject({
  kind: z.literal('new_project'),
  path: text(4096),
  template: text(80),
  name: text(200),
  needs: text(500).nullish(),
  network: z.boolean(),
  files: z.array(text(500)).max(500),
});

const RawPushPreview = z.looseObject({
  kind: z.literal('push'),
  remote: text(200),
  url: text(2000),
  branch: text(300),
  commits: z.array(text(500)).max(50),
});

const DOC_ID = z.string().regex(/^d[0-9a-z]{10}$/);
const BLOCK = z.string().max(20);
/** A document tool's preview (engine capabilities/impl/docstore.py _preview, with ael.documents.grants.with_grants). */
const RawDocPreview = z.looseObject({
  kind: z.literal('document'),
  document: DOC_ID.nullish(),
  title: short(400),
  action: z.string().max(40),
  changes: z.array(z.looseObject({ block: BLOCK, before: z.string().max(2000).nullish(), after: z.string().max(2000).nullish() })).max(50).nullish(),
  total: z.number().int().nullish(),
  moved: z.array(BLOCK).max(50).nullish(),
  rename: z.looseObject({ before: z.string().max(400), after: z.string().max(400) }).nullish(),
  comment: z.looseObject({ block: BLOCK.nullish(), text: z.string().max(2000) }).nullish(),
  blocks: z.number().int().nullish(),
  start: z.string().max(2500).nullish(),
  grants: z.record(z.string(), z.array(DOC_ID).max(50)).nullish(),
});

/** calendar.create's preview. */
const RawEventPreview = z.looseObject({
  kind: z.literal('event'),
  account: z.string().max(40),
  title: z.string().max(400),
  start: z.string().max(40),
  end: z.string().max(40),
  all_day: z.boolean(),
  location: short(400),
  calendar: short(200),
});

/** A connector operation's request (engine connectors/call.py preview; decision 0026, item 1): no credentials in it. */
const RawConnectorPreview = z.looseObject({
  kind: z.literal('connector'),
  service: z.string().max(40),
  title: z.string().max(80),
  account: z.string().max(40),
  label: z.string().max(80),
  operation: z.string().max(80),
  operation_title: z.string().max(200),
  effect: EffectSchema,
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().max(8000),
  body: z.string().max(25_000).nullish(),
  recipients: z.array(z.string().max(400)).max(100).nullish(),
});

function preview(capability: string, raw: unknown): Approval['preview'] {
  const diff = RawDiffPreview.safeParse(raw);
  if (diff.success) {
    const p = diff.data;
    return { kind: 'diff', path: p.path, created: p.created, diff: p.diff, truncated: p.truncated ?? false };
  }
  const command = RawCommandPreview.safeParse(raw);
  if (command.success) {
    const p = command.data;
    const c = p.changes;
    return {
      kind: 'command',
      command: p.command,
      cwd: p.cwd,
      where: p.where,
      rule: p.rule,
      keys: (p.keys ?? []).map((k) => ({ name: k.name, env: k.env })),
      keepsRunning: p.keeps_running === true,
      changes: c
        ? {
            projects: c.projects,
            files: c.files.map((f) => ({ path: f.path, status: f.status, shownWhole: !(f.binary || f.too_large || f.diff_cut), link: f.link === true })),
            diff: c.diff,
            truncated: c.truncated,
            complete: c.complete,
          }
        : null,
    };
  }
  const created = RawNewProjectPreview.safeParse(raw);
  if (created.success) {
    const p = created.data;
    return { kind: 'new_project', path: p.path, template: p.template, name: p.name, needs: p.needs ?? '', network: p.network, files: p.files };
  }
  const push = RawPushPreview.safeParse(raw);
  if (push.success) {
    const p = push.data;
    return { kind: 'push', remote: p.remote, url: p.url, branch: p.branch, commits: p.commits };
  }
  const name = capability.split('@')[0] ?? capability;
  if (name.startsWith('document.')) {
    const doc = RawDocPreview.safeParse(raw);
    if (!doc.success) return undefined;
    const p = doc.data;
    return {
      kind: 'document',
      document: p.document ?? null,
      title: p.title ?? null,
      action: p.action,
      changes: (p.changes ?? []).map((c) => ({ block: c.block, before: c.before ?? null, after: c.after ?? null })),
      total: p.total ?? p.changes?.length ?? 0,
      moved: p.moved ?? [],
      rename: p.rename ? { before: p.rename.before, after: p.rename.after } : null,
      comment: p.comment ? { block: p.comment.block ?? '', text: p.comment.text } : null,
      deleted: p.action === 'delete' && typeof p.blocks === 'number' ? { blocks: p.blocks, start: p.start ?? '' } : null,
      grants: { read: p.grants?.['document.read'] ?? [], write: p.grants?.['document.write'] ?? [] },
    };
  }
  const connector = RawConnectorPreview.safeParse(raw);
  if (connector.success) {
    const c = connector.data;
    return {
      kind: 'connector',
      service: c.service,
      title: c.title,
      account: c.account,
      label: c.label,
      operation: c.operation,
      operationTitle: c.operation_title,
      effect: c.effect,
      method: c.method,
      url: c.url,
      body: c.body ?? null,
      recipients: c.recipients ?? null,
    };
  }
  if (name === 'mail.send') {
    const mail = RawMailPreview.safeParse(raw);
    if (!mail.success) return undefined;
    const m = mail.data;
    return {
      kind: 'mail',
      account: m.account,
      from: m.from,
      to: m.to,
      cc: m.cc,
      bcc: m.bcc,
      subject: m.subject,
      text: m.text,
      marketing: m.marketing,
      reply: m.reply === true,
      leftToday: Math.max(0, m.left_today - m.recipients),
      dailyLimit: m.daily_limit,
    };
  }
  if (name === 'calendar.create') {
    const event = RawEventPreview.safeParse(raw);
    if (!event.success) return undefined;
    const e = event.data;
    return { kind: 'event', account: e.account, title: e.title, start: e.start, end: e.end, allDay: e.all_day, location: e.location, calendar: e.calendar };
  }
  if (name === 'computer.session') {
    const session = RawSessionPreview.safeParse(raw);
    if (!session.success) return undefined;
    const s = session.data.session;
    return { kind: 'computer-session', apps: s.apps, minutes: s.minutes, first: s.first };
  }
  if (name.startsWith('browser.')) {
    const browser = RawBrowserPreview.safeParse(raw);
    if (!browser.success) return undefined;
    const b = browser.data;
    return {
      kind: 'browser',
      action: b.action,
      site: b.site ?? null,
      url: b.url ?? null,
      title: b.title ?? null,
      element: browserElement(b.element),
      target: b.element?.form?.action ?? b.element?.href ?? null,
      risk: b.risk ?? null,
      text: b.text ?? null,
      submit: b.submit === true,
      values: b.values ?? null,
      checked: b.checked ?? null,
      keys: b.keys ?? null,
      files: b.files ?? null,
      path: b.path ?? null,
      fields: b.fields ? b.fields.map((f) => ({ element: browserElement(f.element) ?? 'field', value: f.value })) : null,
    };
  }
  if (!name.startsWith('computer.')) return undefined;
  const parsed = RawComputerPreview.safeParse(raw);
  if (!parsed.success) return undefined;
  const p = parsed.data;
  const element = p.element ? (p.element.name ? `${p.element.role ?? 'element'} '${p.element.name}'` : (p.element.role ?? null)) : null;
  return {
    kind: 'computer',
    action: p.action,
    app: p.app?.name ?? p.app?.app ?? null,
    title: p.app?.title ?? null,
    element,
    irreversible: p.irreversible,
    unknownFocus: p.unknown_focus === true,
    via: p.via,
    description: p.description,
    text: p.text ?? null,
    keys: p.keys ?? null,
    button: p.action === 'click' ? (p.button ?? 'left') : null,
    count: p.action === 'click' ? (p.count ?? 1) : null,
    scroll: p.action === 'scroll' ? { dy: p.dy ?? 0, dx: p.dx ?? 0 } : null,
    question: p.question,
    characters: p.action === 'clipboard_write' ? (p.characters ?? p.text?.length ?? 0) : null,
    shot: p.shot ? { id: p.shot.id, box: p.shot.box } : null,
  };
}

function approval(raw: z.infer<typeof RawApproval>): Approval {
  const out: Approval = {
    runId: raw.run_id,
    node: raw.path,
    capability: raw.capability,
    // An effect the app does not know is shown as the most guarded one.
    effect: effect(raw.effect) ?? 'irreversible',
    args: raw.args ?? {},
    argsHash: raw.args_hash,
    status: raw.status,
    requestedAt: raw.requested_at,
  };
  if (raw.reason) out.reason = raw.reason;
  const shown = preview(raw.capability, raw.preview);
  if (shown) out.preview = shown;
  return out;
}

export function toApprovals(body: unknown): Approval[] {
  const parsed = parse(z.looseObject({ approvals: z.array(RawApproval) }), body, 'an approval list');
  return parsed.approvals.map(approval);
}

const RawNode = z.looseObject({
  path: str,
  kind: str,
  state: str,
  call: optStr,
  effect: optStr,
  attempts: z.number().int().nullish(),
  started_ms: z.number().nullish(),
  finished_ms: z.number().nullish(),
  error: RawError,
  result: z.unknown().optional(),
  args_hash: optStr,
});

function nodeRow(raw: z.infer<typeof RawNode>): NodeRow {
  const row: NodeRow = { path: raw.path, kind: raw.kind, state: NODE_STATES[raw.state] ?? 'pending', attempts: raw.attempts ?? 0 };
  if (raw.call) row.call = raw.call;
  const e = effect(raw.effect);
  if (e) row.effect = e;
  if (raw.started_ms != null) row.startedMs = raw.started_ms;
  if (raw.finished_ms != null) row.finishedMs = raw.finished_ms;
  const error = runError(raw.error);
  if (error) row.error = error;
  if (raw.result !== undefined && raw.result !== null) row.result = raw.result;
  if (raw.args_hash) row.argsHash = raw.args_hash;
  return row;
}

const RawQuestion = z.looseObject({
  run_id: str,
  path: str,
  capability: str,
  request: z.record(z.string(), z.unknown()).nullish(),
  args_hash: str,
  status: str,
  answer: z.unknown().optional(),
  note: optStr,
  asked_at: str,
});

const QUESTION_STATUS = new Set(['pending', 'answered', 'declined']);

function question(raw: z.infer<typeof RawQuestion>): Question | null {
  if (!QUESTION_STATUS.has(raw.status) || !/^[0-9a-f]{64}$/.test(raw.args_hash)) return null;
  const out: Question = {
    runId: raw.run_id,
    node: raw.path,
    capability: raw.capability.split('@')[0] ?? raw.capability,
    request: raw.request ?? {},
    argsHash: raw.args_hash,
    status: raw.status as Question['status'],
    askedAt: raw.asked_at,
  };
  if (raw.answer !== undefined && raw.answer !== null) out.answer = raw.answer;
  if (raw.note) out.note = raw.note.slice(0, 2000);
  return out;
}

const RawMessage = z.looseObject({ seq: z.number().int(), text: str, sent_at: str, delivered_to: optStr, delivered_at: optStr });

function runMessage(raw: z.infer<typeof RawMessage>): RunMessage {
  return { seq: raw.seq, text: raw.text.slice(0, 4000), at: raw.sent_at, deliveredTo: raw.delivered_to ?? null, deliveredAt: raw.delivered_at ?? null };
}

const RawGrants = z.looseObject({
  files: z.array(z.string().max(4096)).max(100).default([]),
  folders: z.array(z.looseObject({ path: z.string().max(4096), write: z.boolean().default(false) })).max(10).default([]),
});

const RawRunDetail = z.looseObject({
  run: RawRun.extend({
    inputs: z.unknown().optional(),
    outputs: z.unknown().optional(),
    workdir: optStr,
    ir: z.unknown().optional(),
  }),
  launch: z.looseObject({ mode: optStr, creator: optStr, workdir: optStr, cloud: z.looseObject({ model: z.string().max(100) }).nullish(), grants: RawGrants.nullish() }).nullish(),
  active: z.boolean().nullish(),
  nodes: z.array(RawNode),
  approvals: z.array(RawApproval),
  questions: z.array(RawQuestion).default([]),
  messages: z.array(RawMessage).default([]),
});

export function toRunDetail(body: unknown): RunDetail {
  const raw = parse(RawRunDetail, body, 'a run');
  const approvals = raw.approvals.map(approval);
  const detail: RunDetail = {
    run: runSummary(raw.run, {
      mode: raw.launch?.mode,
      creator: raw.launch?.creator,
      active: raw.active ?? false,
      pending: approvals.filter((a) => a.status === 'pending').length,
    }),
    inputs: raw.run.inputs ?? {},
    nodes: raw.nodes.map(nodeRow),
    approvals,
    questions: raw.questions.flatMap((q) => question(q) ?? []),
    messages: raw.messages.map(runMessage),
  };
  if (raw.launch?.cloud) detail.cloud = raw.launch.cloud.model;
  if (raw.launch?.grants) detail.grants = { files: raw.launch.grants.files, folders: raw.launch.grants.folders.map((f) => ({ path: f.path, write: f.write })) };
  if (raw.run.outputs !== undefined && raw.run.outputs !== null) detail.outputs = raw.run.outputs;
  const workdir = raw.run.workdir ?? raw.launch?.workdir;
  if (workdir) detail.workdir = workdir;
  const graph = toGraph(raw.run.ir, raw.run.workflow);
  if (graph) detail.graph = graph;
  return detail;
}

// ---------------------------------------------------------------- the graph, from the IR

type RawIrNode = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function irNodes(graph: unknown): RawIrNode[] {
  return isRecord(graph) && Array.isArray(graph.nodes) ? graph.nodes.filter(isRecord) : [];
}

const MAX_DEPTH = 32;

function graphNode(raw: RawIrNode, depth: number, agents: Record<string, unknown>): GraphNode | null {
  if (typeof raw.id !== 'string' || typeof raw.kind !== 'string') return null;
  const node: GraphNode = {
    id: raw.id,
    kind: raw.kind,
    deps: Array.isArray(raw.deps)
      ? raw.deps.filter(isRecord).flatMap((d) => (typeof d.node === 'string' ? [{ node: d.node, kind: typeof d.kind === 'string' ? d.kind : 'data' }] : []))
      : [],
  };
  if (isRecord(raw.call) && typeof raw.call.name === 'string') {
    node.call = { type: typeof raw.call.type === 'string' ? raw.call.type : 'capability', name: raw.call.name };
    if (typeof raw.call.version === 'string') node.call.version = raw.call.version;
    const agent = node.call.type === 'agent' ? agents[node.call.name] : undefined;
    if (isRecord(agent) && isRecord(agent.objective)) {
      const objective = typeof agent.objective.lit === 'string' ? agent.objective.lit : printExpr(agent.objective);
      if (objective) node.objective = objective.slice(0, 2000);
    }
  }
  const e = effect(raw.effect);
  if (e) node.effect = e;
  if (isRecord(raw.args)) node.args = Object.fromEntries(Object.entries(raw.args).map(([k, v]) => [k, printExpr(v)]));
  if (Array.isArray(raw.verify) && raw.verify.length) {
    node.verify = raw.verify.filter(isRecord).map((clause) => {
      const out: { expect: string; message?: string } = { expect: printExpr(clause.expect) };
      const message = isRecord(clause.message) && typeof clause.message.lit === 'string' ? clause.message.lit : undefined;
      if (message) out.message = message;
      return out;
    });
  }
  if (typeof raw.description === 'string' && raw.description) node.description = raw.description;
  if (raw.kind === 'if' && raw.condition !== undefined) node.expr = printExpr(raw.condition);
  if (raw.kind === 'foreach' && raw.iterable !== undefined) node.expr = printExpr(raw.iterable);
  if (raw.kind === 'let' && raw.expr !== undefined) node.expr = printExpr(raw.expr);
  if (raw.kind === 'loop' && raw.condition !== undefined) node.expr = printExpr(raw.condition);
  if (raw.kind === 'match' && raw.value !== undefined) node.expr = printExpr(raw.value);
  if (typeof raw.var === 'string') node.var = raw.var;
  if (typeof raw.timeout_ms === 'number') node.timeoutMs = raw.timeout_ms;
  if (isRecord(raw.retry) && typeof raw.retry.attempts === 'number') node.retryAttempts = raw.retry.attempts;
  if (depth < MAX_DEPTH) {
    const branches: { label: string; nodes: GraphNode[] }[] = [];
    // a match (ael-ir/2): a lane per case, labelled with its values, then else
    if (raw.kind === 'match' && Array.isArray(raw.cases)) {
      for (const c of raw.cases.filter(isRecord)) {
        const values = Array.isArray(c.values) ? c.values.map((v) => JSON.stringify(v)).join(', ') : '';
        branches.push({ label: values.slice(0, 80) || '?', nodes: irNodes(c.body).flatMap((child) => graphNode(child, depth + 1, agents) ?? []) });
      }
    }
    for (const label of ['then', 'else', 'body']) {
      if (raw[label] === undefined) continue;
      const children = irNodes(raw[label]).flatMap((child) => graphNode(child, depth + 1, agents) ?? []);
      branches.push({ label, nodes: children });
    }
    if (branches.length) node.branches = branches;
  }
  return node;
}

/** The workflow's graph from a run's IR document, or undefined if it is not there. */
export function toGraph(ir: unknown, workflow: string): WorkflowGraph | undefined {
  if (!isRecord(ir) || !isRecord(ir.workflows)) return undefined;
  const wf = ir.workflows[workflow];
  if (!isRecord(wf)) return undefined;
  const graph: WorkflowGraph = {
    workflow,
    inputs: isRecord(wf.inputs)
      ? Object.entries(wf.inputs).filter(([, v]) => isRecord(v)).map(([name, v]) => {
          const input = v as Record<string, unknown>;
          const out: WorkflowGraph['inputs'][number] = { name, type: printType(input.type), required: input.required === true };
          if (input.default !== undefined && input.default !== null) out.default = printExpr(input.default);
          return out;
        })
      : [],
    outputs: isRecord(wf.outputs)
      ? Object.entries(wf.outputs).filter(([, v]) => isRecord(v)).map(([name, v]) => {
          const output = v as Record<string, unknown>;
          return { name, type: printType(output.type), expr: printExpr(output.expr) };
        })
      : [],
    nodes: irNodes(wf.graph).flatMap((node) => graphNode(node, 0, isRecord(ir.agents) ? ir.agents : {}) ?? []),
  };
  if (typeof wf.description === 'string' && wf.description) graph.description = wf.description;
  const e = effect(wf.effect);
  if (e) graph.effect = e;
  return graph;
}

// ---------------------------------------------------------------- the rest

export function toReplayReport(body: unknown): ReplayReport {
  const raw = parse(
    z.looseObject({ run_id: str, replay_run_id: optStr, matches: z.boolean(), differences: z.array(z.string()), status: str }),
    body,
    'a replay report',
  );
  const report: ReplayReport = { runId: raw.run_id, matches: raw.matches, differences: raw.differences, status: raw.status };
  if (raw.replay_run_id) report.replayRunId = raw.replay_run_id;
  return report;
}

const RawCapability = z.looseObject({
  name: str,
  version: str,
  description: z.string().nullish(),
  input: z.record(z.string(), z.looseObject({ type: z.unknown(), required: z.boolean().nullish(), description: optStr })).nullish(),
  output: z.unknown().optional(),
  effect: str,
  idempotent: z.boolean().nullish(),
  permissions: z.array(z.looseObject({ scope: str })).nullish(),
  resources: z.array(z.string()).nullish(),
  ui: z.looseObject({ display_name: optStr, category: optStr, icon: optStr, summary: optStr }).nullish(),
  requirements: z.looseObject({ modules: z.array(z.string()).nullish() }).nullish(),
  status: z.looseObject({ state: z.unknown(), reasons: z.array(z.string()).nullish() }).nullish(),
  tool: z.boolean().nullish(),
});

const READINESS = new Set(['ready', 'needs_setup', 'unsupported']);

function readiness(raw: z.infer<typeof RawCapability>['status']): Capability['status'] {
  const state = raw?.state;
  if (typeof state !== 'string' || !READINESS.has(state)) return { state: 'unknown', reasons: [] };
  return { state: state as Capability['status']['state'], reasons: (raw?.reasons ?? []).slice(0, 10) };
}

const RawToolSearch = z.looseObject({
  mode: z.enum(['hybrid', 'keyword', 'list']),
  results: z.array(z.looseObject({ name: z.string(), score: z.number(), matched: z.array(z.enum(['keyword', 'meaning'])) })),
});

/** GET /v1/capabilities/search: the names, best first, and how they were ranked. */
export function toToolSearch(body: unknown): ToolSearch {
  const parsed = parse(RawToolSearch, body, 'a tool search');
  return { mode: parsed.mode, results: parsed.results.map((r) => ({ name: r.name, score: r.score, matched: r.matched })) };
}

export function toCapabilities(body: unknown): Capability[] {
  const parsed = parse(z.looseObject({ capabilities: z.array(RawCapability) }), body, 'a capability list');
  return parsed.capabilities.map((raw) => {
    const cap: Capability = {
      name: raw.name,
      version: raw.version,
      displayName: raw.ui?.display_name || raw.name,
      category: raw.ui?.category || raw.name.split('.')[0] || 'other',
      description: raw.description ?? '',
      effect: effect(raw.effect) ?? 'irreversible',
      idempotent: raw.idempotent ?? false,
      scopes: [...new Set((raw.permissions ?? []).map((p) => p.scope))],
      resources: raw.resources ?? [],
      modules: raw.requirements?.modules ?? [],
      status: readiness(raw.status),
      inputs: Object.entries(raw.input ?? {}).map(([name, p]) => {
        const input: Capability['inputs'][number] = { name, type: printType(p.type), required: p.required ?? false };
        if (p.description) input.description = p.description;
        return input;
      }),
      output: raw.output === undefined || raw.output === null ? 'None' : printType(raw.output),
      tool: raw.tool === true,
    };
    if (raw.ui?.icon) cap.icon = raw.ui.icon;
    if (raw.ui?.summary) cap.summary = raw.ui.summary;
    return cap;
  });
}

function problemText(problem: unknown): string | undefined {
  if (problem === null || problem === undefined) return undefined;
  if (typeof problem === 'string') return problem;
  if (isRecord(problem) && typeof problem.message === 'string') {
    return typeof problem.type === 'string' ? `${problem.type}: ${problem.message}` : problem.message;
  }
  return JSON.stringify(problem);
}

export function toModels(body: unknown): Models {
  const parsed = parse(
    z.looseObject({
      roles: z.array(
        z.looseObject({ name: str, model: str, provider: str, url: optStr, describe: optStr, available: z.boolean().nullish(), problem: z.unknown().optional() }),
      ),
      allow_remote: z.boolean().nullish(),
    }),
    body,
    'a model list',
  );
  return {
    allowRemote: parsed.allow_remote ?? false,
    roles: parsed.roles.map((raw) => {
      const role: Models['roles'][number] = { name: raw.name, model: raw.model, provider: raw.provider };
      if (raw.url) role.url = raw.url;
      if (raw.describe) role.describe = raw.describe;
      if (raw.available !== null && raw.available !== undefined) role.available = raw.available;
      const problem = problemText(raw.problem);
      if (problem) role.problem = problem;
      return role;
    }),
  };
}

export function toPolicy(body: unknown): Policy {
  const raw = parse(z.looseObject({ path: str, text: z.string().nullish(), describe: z.string().nullish(), problem: z.unknown().optional() }), body, 'a policy');
  const policy: Policy = { path: raw.path, text: raw.text ?? '', describe: raw.describe ?? '' };
  const problem = problemText(raw.problem);
  if (problem) policy.problem = problem;
  return policy;
}

export function toCancelled(body: unknown): { status: RunStatus } {
  const raw = parse(z.looseObject({ status: str }), body, 'a cancel answer');
  return { status: runStatus(raw.status) };
}

export function toResumed(body: unknown, runId: string): { runId: string } {
  const raw = parse(z.looseObject({ run_id: str.nullish() }), body, 'a resume answer');
  return { runId: raw.run_id ?? runId };
}

export function toDecision(body: unknown): { decision: 'approved' | 'denied'; resumed: boolean } {
  const raw = parse(z.looseObject({ decision: z.enum(['approved', 'denied']), resumed: z.boolean().nullish() }), body, 'a decision answer');
  return { decision: raw.decision, resumed: raw.resumed ?? false };
}

// -- the editor ------------------------------------------------------------------------

const RawDiagnostic = z.looseObject({
  code: str,
  severity: str,
  message: str,
  line: z.number().int(),
  col: z.number().int(),
  // An engine without end positions sends only the start.
  end_line: z.number().int().optional(),
  end_col: z.number().int().optional(),
  hint: optStr,
});

export function toDiagnostics(raw: unknown): Diagnostic[] {
  return parse(z.array(RawDiagnostic), raw, 'diagnostics').map((d) => {
    const line = Math.max(0, d.line);
    const col = Math.max(0, d.col);
    const diagnostic: Diagnostic = {
      code: d.code,
      severity: d.severity === 'warning' ? 'warning' : 'error',
      message: d.message,
      line,
      col,
      endLine: Math.max(line, d.end_line ?? line),
      endCol: d.end_line !== undefined && d.end_line > line ? Math.max(0, d.end_col ?? 0) : Math.max(col, d.end_col ?? col),
    };
    if (d.hint) diagnostic.hint = d.hint;
    return diagnostic;
  });
}

export function toCheckResult(body: unknown): CheckResult {
  const raw = parse(z.looseObject({ ok: z.boolean(), diagnostics: z.array(z.unknown()) }), body, 'a check result');
  return { ok: raw.ok, diagnostics: toDiagnostics(raw.diagnostics) };
}

const RawInput = z.looseObject({ type: z.unknown(), required: z.boolean(), default: z.unknown().nullish() });
const RawCompiled = z.looseObject({
  ok: z.literal(true),
  ir: z.looseObject({
    workflows: z.record(
      str,
      z.looseObject({ name: str, description: optStr, effect: optStr, inputs: z.record(str, RawInput) }),
    ),
  }),
  plan: z.record(str, str),
  steps: z.record(str, z.array(z.unknown())).optional(),
  sites: z.record(str, z.array(z.string().max(260)).max(20)).optional(),
  diagnostics: z.array(z.unknown()),
});

const RawNeed = z.looseObject({ scope: str, target: z.string().nullish(), literal: z.unknown().optional(), granted: z.enum(['granted', 'missing', 'depends']).nullish() });
const RawStep = z.looseObject({
  id: str,
  call: z.string().nullish(),
  kind: z.string().default('call'),
  effect: z.string().nullish(),
  description: z.string().nullish(),
  objective: z.string().nullish(),
  needs: z.array(RawNeed).default([]),
  approval: z.boolean().nullish(),
});

/** The plan as data, for the Assistant's plan card; steps the app does not understand are left out. */
export function toPlanSteps(raw: unknown[]): PlanStep[] {
  const out: PlanStep[] = [];
  for (const item of raw) {
    const step = RawStep.safeParse(item);
    if (!step.success) continue;
    out.push({
      id: step.data.id,
      call: step.data.call ?? null,
      kind: step.data.kind,
      effect: effect(step.data.effect ?? undefined) ?? null,
      description: step.data.description ?? null,
      objective: step.data.objective ?? null,
      needs: step.data.needs.map((n) => ({ scope: n.scope, target: n.target ?? null, literal: n.literal ?? null, granted: n.granted ?? null })),
      approval: step.data.approval ?? null,
    });
  }
  return out;
}

/** The workflows a compiled source can run (the engine's entry workflows), with their inputs. */
export function toCompileResult(body: unknown): CompileResult {
  const raw = parse(RawCompiled, body, 'a compile result');
  const workflows: RunnableWorkflow[] = Object.entries(raw.plan).map(([name, plan]) => {
    const wf = raw.ir.workflows[name];
    if (!wf) throw new EngineRequestError('bad_response', `The engine's plan names a workflow it did not compile (${name}).`);
    const workflow: RunnableWorkflow = {
      name,
      effect: effect(wf.effect) ?? 'irreversible',
      plan,
      inputs: Object.entries(wf.inputs).map(([inputName, spec]) => {
        const { kind, optional } = inputKind(spec.type);
        const input: RunnableWorkflow['inputs'][number] = {
          name: inputName,
          type: printType(spec.type),
          kind,
          optional,
          required: spec.required && (spec.default === null || spec.default === undefined),
        };
        if (spec.default !== null && spec.default !== undefined) input.default = printExpr(spec.default);
        return input;
      }),
    };
    if (wf.description) workflow.description = wf.description;
    const steps = raw.steps?.[name];
    if (steps) workflow.steps = toPlanSteps(steps);
    const sites = raw.sites?.[name];
    if (sites?.length) workflow.sites = sites.slice(0, 20);
    return workflow;
  });
  return { ok: true, workflows, diagnostics: toDiagnostics(raw.diagnostics) };
}

/** A compile that failed for the source's own errors: the diagnostics say why. */
export function toCompileErrors(details: Record<string, unknown>): CompileResult {
  return { ok: false, diagnostics: toDiagnostics(details.diagnostics ?? []) };
}

export function toStartedRun(body: unknown): StartedRun {
  const raw = parse(z.looseObject({ run_id: str, mode: z.enum(['run', 'dry_run']), workflow: str }), body, 'a started run');
  return { runId: raw.run_id, mode: raw.mode, workflow: raw.workflow };
}
