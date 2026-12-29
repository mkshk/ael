// View models: what the renderer gets from the engine, after the main process has checked
// and reshaped the engine's JSON (src/main/engine/views.ts). Strict schemas: the main process
// validates every answer against them before it crosses the IPC bridge.
//
// Values that come from workflows and capabilities (arguments, results, inputs) stay
// `unknown` JSON: the renderer only ever shows them as text, never interprets them.
import { z } from 'zod';

export const effects = ['read', 'write', 'external', 'irreversible'] as const;
export const EffectSchema = z.enum(effects);
export type Effect = z.infer<typeof EffectSchema>;

export const runStatuses = ['running', 'waiting', 'succeeded', 'failed', 'cancelled'] as const;
export const RunStatusSchema = z.enum(runStatuses);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const nodeStates = ['pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'cancelled'] as const;
export const NodeStateSchema = z.enum(nodeStates);
export type NodeState = z.infer<typeof NodeStateSchema>;

/** Engine run ids and node paths: what may appear in an IPC request. */
export const RunIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const NodePathSchema = z.string().min(1).max(512);
export const ArgsHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const JsonSchema = z.unknown();

export const RunErrorSchema = z
  .object({
    type: z.string(),
    message: z.string(),
    step: z.string().optional(),
  })
  .strict();
export type RunError = z.infer<typeof RunErrorSchema>;

export const RunSummarySchema = z
  .object({
    id: RunIdSchema,
    workflow: z.string(),
    status: RunStatusSchema,
    /** How it was launched: run, mock, dry_run or replay. */
    mode: z.string(),
    creator: z.string().optional(),
    parentRunId: z.string().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** The engine is executing it right now. */
    active: z.boolean(),
    pendingApprovals: z.number().int().nonnegative(),
    error: RunErrorSchema.optional(),
  })
  .strict();
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const NodeRowSchema = z
  .object({
    path: NodePathSchema,
    kind: z.string(),
    state: NodeStateSchema,
    call: z.string().optional(),
    effect: EffectSchema.optional(),
    attempts: z.number().int().nonnegative(),
    startedMs: z.number().optional(),
    finishedMs: z.number().optional(),
    error: RunErrorSchema.optional(),
    result: JsonSchema.optional(),
    argsHash: z.string().optional(),
  })
  .strict();
export type NodeRow = z.infer<typeof NodeRowSchema>;

export const DiffPreviewSchema = z
  .object({
    kind: z.literal('diff'),
    path: z.string(),
    created: z.boolean(),
    diff: z.string(),
    truncated: z.boolean(),
  })
  .strict();

/** A computer-use action, as the engine resolved it before asking (docs/decisions/0012). */
export const ComputerPreviewSchema = z
  .object({
    kind: z.literal('computer'),
    /** click, type, key, scroll, observe, look, open (an app), clipboard_read or clipboard_write. */
    action: z.string(),
    /** The app at the target (its name, else its identifier), and its window's title. */
    app: z.string().nullable(),
    title: z.string().nullable(),
    /** The element at the target, as "role 'name'"; null when the app shows AEL none. */
    element: z.string().nullable(),
    /** Why the action may not be undone, when the engine thinks so. */
    irreversible: z.string().nullable(),
    /** Typing where AEL cannot tell which field has the keyboard. */
    unknownFocus: z.boolean(),
    /** How the target was found: tree (an element id), vision (a description), focus or screen. */
    via: z.string().nullable(),
    /** The description the vision model looked for. */
    description: z.string().nullable(),
    text: z.string().nullable(),
    keys: z.array(z.string()).nullable(),
    button: z.string().nullable(),
    count: z.number().int().nullable(),
    scroll: z.object({ dy: z.number().int(), dx: z.number().int() }).strict().nullable(),
    question: z.string().nullable(),
    /** A clipboard write: how many characters it puts there (`text` shows the first 2000). */
    characters: z.number().int().nullable(),
    /** The saved screenshot and the target's box in it (screen coordinates), for the card's picture. */
    shot: z.object({ id: z.string(), box: z.tuple([z.number(), z.number(), z.number(), z.number()]) }).strict().nullable(),
  })
  .strict();
export type ComputerPreview = z.infer<typeof ComputerPreviewSchema>;

/** A step in AEL's browser (docs/decisions/0024): on which site, which element, and why it asks. */
export const BrowserPreviewSchema = z
  .object({
    kind: z.literal('browser'),
    /** click, type, fill, select, check, press, hover, scroll, upload or download. */
    action: z.string(),
    site: z.string().nullable(),
    url: z.string().nullable(),
    title: z.string().nullable(),
    /** The element, as "role 'name'"; null for a download from an address or a key press on the page. */
    element: z.string().nullable(),
    /** The address a link or a form goes to, when the element has one. */
    target: z.string().nullable(),
    /** Why the step asks: it submits a form, pays, deletes, posts, uploads files. Null when the run's settings ask for every step. */
    risk: z.string().nullable(),
    text: z.string().nullable(),
    submit: z.boolean(),
    values: z.array(z.string()).nullable(),
    checked: z.boolean().nullable(),
    keys: z.array(z.string()).nullable(),
    files: z.array(z.string()).nullable(),
    /** Where a download is saved. */
    path: z.string().nullable(),
    fields: z.array(z.object({ element: z.string(), value: z.string() }).strict()).nullable(),
  })
  .strict();
export type BrowserPreview = z.infer<typeof BrowserPreviewSchema>;

/** A run's computer-use session: these apps, for this long (docs/decisions/0012). */
export const ComputerSessionPreviewSchema = z
  .object({
    kind: z.literal('computer-session'),
    apps: z.array(z.string()),
    minutes: z.number().int().positive(),
    /** The step's capability that asked first. */
    first: z.string().nullable(),
  })
  .strict();
export type ComputerSessionPreview = z.infer<typeof ComputerSessionPreviewSchema>;

/** A message mail.send would send, exactly as it would go (docs/decisions/0013). */
export const MailPreviewSchema = z
  .object({
    kind: z.literal('mail'),
    account: z.string(),
    from: z.string(),
    to: z.array(z.string()),
    cc: z.array(z.string()),
    bcc: z.array(z.string()),
    subject: z.string(),
    /** The whole text, with the marketing footer when there is one. */
    text: z.string(),
    marketing: z.boolean(),
    reply: z.boolean(),
    /** Recipients today on this account after this one, of the daily cap. */
    leftToday: z.number().int(),
    dailyLimit: z.number().int(),
  })
  .strict();
export type MailPreview = z.infer<typeof MailPreviewSchema>;

/** A file a coding task changed since the person last approved one of its commands (decision 0023, item 1). */
export const ChangedFileSchema = z
  .object({
    path: z.string(),
    status: z.enum(['added', 'modified', 'deleted']),
    /** Too large or binary: listed, its content not shown. */
    shownWhole: z.boolean(),
    link: z.boolean(),
  })
  .strict();
export type ChangedFile = z.infer<typeof ChangedFileSchema>;

/** A command the coding agent would run (terminal.run, process.start, code.test, code.format, code.install), where,
 * and in a project the task created, every change since the last command the person approved. */
export const CommandPreviewSchema = z
  .object({
    kind: z.literal('command'),
    command: z.string(),
    cwd: z.string(),
    /** host, or "container <image>" */
    where: z.string(),
    /** The person's allow rule that matches it (it still asks while there are changes to review). */
    rule: z.string().nullable(),
    /** Saved API keys the command gets, each in its variable (decision 0026, item 4): such a command always asks. */
    keys: z.array(z.object({ name: z.string(), env: z.string() }).strict()),
    /** process.start: it keeps running after the step (a dev server). */
    keepsRunning: z.boolean(),
    changes: z
      .object({
        projects: z.array(z.string()),
        files: z.array(ChangedFileSchema),
        diff: z.string(),
        truncated: z.boolean(),
        /** false when a project was too large to compare whole: the list may miss some files. */
        complete: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CommandPreview = z.infer<typeof CommandPreviewSchema>;

/** A project code.new_project would create from one of AEL's templates. */
export const NewProjectPreviewSchema = z
  .object({
    kind: z.literal('new_project'),
    path: z.string(),
    template: z.string(),
    name: z.string(),
    needs: z.string(),
    /** Its install downloads packages from the internet. */
    network: z.boolean(),
    files: z.array(z.string()),
  })
  .strict();
export type NewProjectPreview = z.infer<typeof NewProjectPreviewSchema>;

/** The commits git.push would send, and where. */
export const PushPreviewSchema = z
  .object({ kind: z.literal('push'), remote: z.string(), url: z.string(), branch: z.string(), commits: z.array(z.string()) })
  .strict();
export type PushPreview = z.infer<typeof PushPreviewSchema>;

/** An event calendar.create would add. */
/**
 * A document tool's request (decision 0025): the task did not create the document and the person did not attach
 * it. What would change, block by block (Markdown before and after; null: added or removed), and what approving
 * lets the task do in this run (`grants`: the documents it may then read and change without asking).
 */
export const DocPreviewSchema = z
  .object({
    kind: z.literal('document'),
    document: z.string().nullable(),
    title: z.string().nullable(),
    /** The tool's action: insert, update_block, delete_blocks, replace_section, move_blocks, comment, insert_chart, rename, delete, read, ... */
    action: z.string(),
    changes: z.array(z.object({ block: z.string(), before: z.string().nullable(), after: z.string().nullable() }).strict()),
    /** How many blocks change in all (changes shows the first ones). */
    total: z.number().int(),
    moved: z.array(z.string()),
    rename: z.object({ before: z.string(), after: z.string() }).strict().nullable(),
    comment: z.object({ block: z.string(), text: z.string() }).strict().nullable(),
    /** Deleting the document: how many blocks it has, and how it starts. */
    deleted: z.object({ blocks: z.number().int(), start: z.string() }).strict().nullable(),
    grants: z.object({ read: z.array(z.string()), write: z.array(z.string()) }).strict(),
  })
  .strict();
export type DocPreview = z.infer<typeof DocPreviewSchema>;

export const EventPreviewSchema = z
  .object({
    kind: z.literal('event'),
    account: z.string(),
    title: z.string(),
    start: z.string(),
    end: z.string(),
    allDay: z.boolean(),
    location: z.string().nullable(),
    calendar: z.string().nullable(),
  })
  .strict();
export type EventPreview = z.infer<typeof EventPreviewSchema>;

/** A connector operation that asks (decision 0026, item 1): the account, and the request as it would be sent. */
export const ConnectorPreviewSchema = z
  .object({
    kind: z.literal('connector'),
    service: z.string(),
    title: z.string(),
    account: z.string(),
    label: z.string(),
    operation: z.string(),
    operationTitle: z.string(),
    effect: EffectSchema,
    method: z.string(),
    url: z.string(),
    /** The body as sent (JSON indented), or what a file upload carries; null: none. */
    body: z.string().nullable(),
    /** An operation that sends email: who it goes to. */
    recipients: z.array(z.string()).nullable(),
  })
  .strict();
export type ConnectorPreview = z.infer<typeof ConnectorPreviewSchema>;

export const ApprovalSchema = z
  .object({
    runId: RunIdSchema,
    node: NodePathSchema,
    capability: z.string(),
    effect: EffectSchema,
    args: z.record(z.string(), JsonSchema),
    argsHash: ArgsHashSchema,
    reason: z.string().optional(),
    status: z.string(),
    requestedAt: z.string(),
    /** What the call would do, from the capability itself: workspace.edit's diff, computer use's target, the message mail.send would send. */
    preview: z
      .discriminatedUnion('kind', [
        DiffPreviewSchema,
        ComputerPreviewSchema,
        ComputerSessionPreviewSchema,
        BrowserPreviewSchema,
        MailPreviewSchema,
        EventPreviewSchema,
        CommandPreviewSchema,
        NewProjectPreviewSchema,
        PushPreviewSchema,
        DocPreviewSchema,
        ConnectorPreviewSchema,
      ])
      .optional(),
  })
  .strict();
export type Approval = z.infer<typeof ApprovalSchema>;

export const GraphDepSchema = z.object({ node: z.string(), kind: z.string() }).strict();

export interface GraphNode {
  id: string;
  kind: string;
  call?: { type: string; name: string; version?: string };
  effect?: Effect;
  deps: { node: string; kind: string }[];
  /** Step arguments, printed as AEL expressions. */
  args?: Record<string, string>;
  verify?: { expect: string; message?: string }[];
  description?: string;
  /** A step that calls an agent (a task's block): the agent's objective, as written or as source text. */
  objective?: string;
  /** if: the condition; foreach: the list it iterates; let: the value. */
  expr?: string;
  /** foreach: the loop variable. */
  var?: string;
  timeoutMs?: number;
  retryAttempts?: number;
  /** if: then and else; foreach and parallel: body. */
  branches?: { label: string; nodes: GraphNode[] }[];
}

export const GraphNodeSchema: z.ZodType<GraphNode> = z.lazy(() =>
  z
    .object({
      id: z.string(),
      kind: z.string(),
      call: z.object({ type: z.string(), name: z.string(), version: z.string().optional() }).strict().optional(),
      effect: EffectSchema.optional(),
      deps: z.array(GraphDepSchema),
      args: z.record(z.string(), z.string()).optional(),
      verify: z.array(z.object({ expect: z.string(), message: z.string().optional() }).strict()).optional(),
      description: z.string().optional(),
      objective: z.string().optional(),
      expr: z.string().optional(),
      var: z.string().optional(),
      timeoutMs: z.number().optional(),
      retryAttempts: z.number().int().optional(),
      branches: z.array(z.object({ label: z.string(), nodes: z.array(GraphNodeSchema) }).strict()).optional(),
    })
    .strict(),
);

export const WorkflowGraphSchema = z
  .object({
    workflow: z.string(),
    description: z.string().optional(),
    effect: EffectSchema.optional(),
    inputs: z.array(
      z.object({ name: z.string(), type: z.string(), required: z.boolean(), default: z.string().optional() }).strict(),
    ),
    outputs: z.array(z.object({ name: z.string(), type: z.string(), expr: z.string() }).strict()),
    nodes: z.array(GraphNodeSchema),
  })
  .strict();
export type WorkflowGraph = z.infer<typeof WorkflowGraphSchema>;

/** A question a run asked the person (engine docs/PERSON.md): what to show, and how it was answered. */
export const QuestionSchema = z
  .object({
    runId: RunIdSchema,
    node: NodePathSchema,
    /** The human.* capability, without its version: human.ask, human.choose, human.form, human.request_files, ... */
    capability: z.string(),
    /** What the person is shown: the question's arguments as the workflow or the agent wrote them. */
    request: z.record(z.string(), JsonSchema),
    argsHash: ArgsHashSchema,
    status: z.enum(['pending', 'answered', 'declined']),
    answer: JsonSchema.optional(),
    note: z.string().optional(),
    askedAt: z.string(),
  })
  .strict();
export type Question = z.infer<typeof QuestionSchema>;

/** A message the person sent to a run, and the turn it reached its agent at. */
export const RunMessageSchema = z
  .object({ seq: z.number().int(), text: z.string(), at: z.string(), deliveredTo: z.string().nullable(), deliveredAt: z.string().nullable() })
  .strict();
export type RunMessage = z.infer<typeof RunMessageSchema>;

export const RunDetailSchema = z
  .object({
    run: RunSummarySchema,
    inputs: JsonSchema,
    outputs: JsonSchema.optional(),
    workdir: z.string().optional(),
    nodes: z.array(NodeRowSchema),
    approvals: z.array(ApprovalSchema),
    questions: z.array(QuestionSchema),
    messages: z.array(RunMessageSchema),
    /** The cloud model the person chose for this run (the Tasks screen's plan card); absent: local. */
    cloud: z.string().optional(),
    /** Files and folders the person attached when it started. */
    grants: z.object({ files: z.array(z.string()), folders: z.array(z.object({ path: z.string(), write: z.boolean() }).strict()) }).strict().optional(),
    /** From the run's IR; absent if the IR is missing or not understood. */
    graph: WorkflowGraphSchema.optional(),
  })
  .strict();
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const ReplayReportSchema = z
  .object({
    runId: z.string(),
    replayRunId: z.string().optional(),
    matches: z.boolean(),
    differences: z.array(z.string()),
    status: z.string(),
  })
  .strict();
export type ReplayReport = z.infer<typeof ReplayReportSchema>;

export const CapabilitySchema = z
  .object({
    name: z.string(),
    version: z.string(),
    displayName: z.string(),
    category: z.string(),
    icon: z.string().optional(),
    summary: z.string().optional(),
    description: z.string(),
    effect: EffectSchema,
    idempotent: z.boolean(),
    /** Permission scopes it needs, like filesystem.read. */
    scopes: z.array(z.string()),
    resources: z.array(z.string()),
    /** Optional modules it needs (models, browser, docker, ...). */
    modules: z.array(z.string()),
    /** Whether it can run here now (engine ael/readiness.py); `unknown` if the engine did not say. */
    status: z.object({ state: z.enum(['ready', 'needs_setup', 'unsupported', 'unknown']), reasons: z.array(z.string()) }).strict(),
    inputs: z.array(
      z
        .object({ name: z.string(), type: z.string(), required: z.boolean(), description: z.string().optional() })
        .strict(),
    ),
    output: z.string(),
    /** A saved tool (a workflow used as a capability) rather than a built-in. */
    tool: z.boolean(),
  })
  .strict();
export type Capability = z.infer<typeof CapabilitySchema>;

/** A tool search (engine ael/toolindex.py, GET /v1/capabilities/search). */
export const ToolSearchQuerySchema = z
  .object({
    query: z.string().max(500),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type ToolSearchQuery = z.infer<typeof ToolSearchQuerySchema>;

export const ToolSearchSchema = z
  .object({
    /** hybrid: by words and by meaning; keyword: by words alone (no embed model, or none yet); list: no query. */
    mode: z.enum(['hybrid', 'keyword', 'list']),
    /** Best first. */
    results: z.array(
      z
        .object({
          name: z.string(),
          score: z.number(),
          matched: z.array(z.enum(['keyword', 'meaning'])),
        })
        .strict(),
    ),
  })
  .strict();
export type ToolSearch = z.infer<typeof ToolSearchSchema>;

export const ModelRoleSchema = z
  .object({
    name: z.string(),
    model: z.string(),
    provider: z.string(),
    url: z.string().optional(),
    describe: z.string().optional(),
    /** Only when checked: whether the server lists the model. */
    available: z.boolean().optional(),
    problem: z.string().optional(),
  })
  .strict();
export type ModelRole = z.infer<typeof ModelRoleSchema>;

export const ModelsSchema = z.object({ roles: z.array(ModelRoleSchema), allowRemote: z.boolean() }).strict();
export type Models = z.infer<typeof ModelsSchema>;

export const PolicySchema = z
  .object({
    path: z.string(),
    text: z.string(),
    describe: z.string(),
    problem: z.string().optional(),
  })
  .strict();
export type Policy = z.infer<typeof PolicySchema>;

/** One stored or live run event (engine/docs/EVENTS.md), as the engine sent it. */
export const RunEventSchema = z
  .object({
    /** The SSE id: `execution.seq`. */
    id: z.string(),
    event: z.string(),
    data: z.record(z.string(), JsonSchema),
  })
  .strict();
export type RunEvent = z.infer<typeof RunEventSchema>;

/** Pushed to the renderer for each watched run. */
export const RunStreamMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('event'), watchId: z.string(), event: RunEventSchema }).strict(),
  /** The run is no longer executing: the stream ended with this status. */
  z.object({ kind: z.literal('end'), watchId: z.string(), status: z.string() }).strict(),
  /** The stream broke; the main process reconnects and resumes after the last event. */
  z.object({ kind: z.literal('reconnecting'), watchId: z.string() }).strict(),
]);
export type RunStreamMessage = z.infer<typeof RunStreamMessageSchema>;

export const DecisionSchema = z
  .object({
    runId: RunIdSchema,
    node: NodePathSchema,
    decision: z.enum(['approve', 'deny']),
    argsHash: ArgsHashSchema,
  })
  .strict();
export type Decision = z.infer<typeof DecisionSchema>;

export const DecisionResultSchema = z
  .object({ decision: z.enum(['approved', 'denied']), resumed: z.boolean() })
  .strict();
export type DecisionResult = z.infer<typeof DecisionResultSchema>;
