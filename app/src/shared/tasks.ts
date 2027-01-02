// The Tasks screen (docs/decisions/0022): chat-style threads in which each request is a task. A request
// gets a plan from the planner; nothing runs until the person presses Start on the plan card. The run's
// progress, its questions, approvals and messages, its result and the follow-ups after it all stay in the
// thread. Threads are kept in the app's data folder, per profile; the runs themselves are the engine's.
import { z } from 'zod';
import { CloudModelSchema } from './cloud';
import { DocIdSchema, MAX_DOC_TITLE } from './docs';
import { MAX_SOURCE_CHARS } from './editor';
import { ArgsHashSchema, NodePathSchema, RunIdSchema } from './views';

export const ThreadIdSchema = z.string().regex(/^t[0-9a-f]{12}$/);
export const EntryIdSchema = z.string().regex(/^e[0-9a-f]{12}$/);
export const TaskModeSchema = z.enum(['task', 'tool']);
export type TaskMode = z.infer<typeof TaskModeSchema>;

export const MAX_REQUEST = 4000;
export const MAX_MESSAGE = 4000;
export const MAX_QUESTION = 2000;
export const MAX_THREADS = 100;
export const MAX_ENTRIES = 200;
export const MAX_ATTACHED_FILES = 100;
export const MAX_ATTACHED_FOLDERS = 10;
export const MAX_ATTACHED_DOCS = 20;

const PathSchema = z.string().min(1).max(4096);
/** `code`: for the coding tools (decision 0023, item 2): the code, git and command tools may work there, for that
 * run, every change and command under D9; it grants no plain file writes, so `write` is false with it. */
export const AttachedFolderSchema = z.object({ path: PathSchema, write: z.boolean(), code: z.boolean().optional() }).strict();
/** One of AEL's documents (decision 0025): the run reads and changes it without asking, as it does the ones it
 * creates. The title is what the person saw when they attached it, for the request and the planner. */
export const AttachedDocSchema = z.object({ id: DocIdSchema, title: z.string().max(MAX_DOC_TITLE) }).strict();
export type AttachedDoc = z.infer<typeof AttachedDocSchema>;
export const AttachmentsSchema = z
  .object({
    files: z.array(PathSchema).max(MAX_ATTACHED_FILES),
    folders: z.array(AttachedFolderSchema).max(MAX_ATTACHED_FOLDERS),
    /** Absent on requests from before M16. */
    documents: z.array(AttachedDocSchema).max(MAX_ATTACHED_DOCS).optional(),
  })
  .strict();
export type Attachments = z.infer<typeof AttachmentsSchema>;
export const NO_ATTACHMENTS: Attachments = { files: [], folders: [] };

export const AttemptSchema = z
  .object({ round: z.number().int(), mode: z.string(), errors: z.number().int(), warnings: z.number().int(), seconds: z.number() })
  .strict();

const base = { id: EntryIdSchema, at: z.string() };

/** What the person asked for: a task, or (mode `tool`) a reusable tool. */
export const RequestEntrySchema = z
  .object({
    ...base,
    kind: z.literal('request'),
    text: z.string().max(MAX_REQUEST),
    mode: TaskModeSchema,
    attachments: AttachmentsSchema,
    /** Set when a follow-up asked for more: what the task before it produced, for the planner. */
    context: z.string().max(8000).nullable(),
  })
  .strict();
export type RequestEntry = z.infer<typeof RequestEntrySchema>;

/** The planner's question when a request could mean two things (decision 0031): a file it names after "in" that
 * is there already, to read or to write the result to. The plan is drafted as the model read it; the person's
 * choice goes to the planner (its `clarify`) and the plan is drafted again. */
export const PlanQuestionSchema = z
  .object({
    text: z.string().max(500),
    path: z.string().max(4096),
    options: z.array(z.object({ label: z.string().max(200), clarify: z.string().max(5000) }).strict()).min(2).max(4),
    chosen: z.number().int().min(0).max(3).nullable(),
  })
  .strict();
export type PlanQuestion = z.infer<typeof PlanQuestionSchema>;

/** The planner's plan for a request: drafting, ready (a source that checks) or failed. */
export const PlanEntrySchema = z
  .object({
    ...base,
    kind: z.literal('plan'),
    request: EntryIdSchema,
    status: z.enum(['drafting', 'ready', 'failed']),
    source: z.string().max(MAX_SOURCE_CHARS).nullable(),
    model: z.string().nullable(),
    error: z.string().nullable(),
    attempts: z.array(AttemptSchema).max(10),
    /** Drafted as blocks (loop agents with replanning, TASKS.md) or as one plain workflow (a tool). */
    blocks: z.boolean(),
    /** The person chose to run this task on their cloud model (the plan card's offer); null: local. */
    cloud: CloudModelSchema.nullable(),
    /** The saved tool this plan became. */
    tool: z.string().nullable(),
    /** Absent on plans from before M22. */
    question: PlanQuestionSchema.nullable().optional(),
  })
  .strict();
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

/** A run the person started from a plan. Its state is the engine's (GET /v1/runs/{id}). */
export const RunEntrySchema = z
  .object({
    ...base,
    kind: z.literal('run'),
    plan: EntryIdSchema,
    runId: RunIdSchema,
    mode: z.enum(['run', 'dry_run']),
    workflow: z.string().max(200),
    cloud: CloudModelSchema.nullable(),
  })
  .strict();
export type RunEntry = z.infer<typeof RunEntrySchema>;

/** A message the person sent to a running task; the engine says when it was delivered. */
export const MessageEntrySchema = z
  .object({ ...base, kind: z.literal('message'), runId: RunIdSchema, text: z.string().max(MAX_MESSAGE), seq: z.number().int().nullable() })
  .strict();
export type MessageEntry = z.infer<typeof MessageEntrySchema>;

/** A question about a task that has ended, answered from its record (POST /v1/runs/{id}/ask). */
export const FollowupEntrySchema = z
  .object({
    ...base,
    kind: z.literal('followup'),
    runId: RunIdSchema,
    question: z.string().max(MAX_QUESTION),
    status: z.enum(['asking', 'answered', 'failed']),
    /** answer: a question about the task; new_task: a request to do more, drafted as a new plan. */
    route: z.enum(['answer', 'new_task']).nullable(),
    answer: z.string().max(4000).nullable(),
    model: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type FollowupEntry = z.infer<typeof FollowupEntrySchema>;

export const EntrySchema = z.discriminatedUnion('kind', [RequestEntrySchema, PlanEntrySchema, RunEntrySchema, MessageEntrySchema, FollowupEntrySchema]);
export type Entry = z.infer<typeof EntrySchema>;

export const ThreadSchema = z
  .object({ id: ThreadIdSchema, title: z.string().max(200), created: z.string(), updated: z.string(), entries: z.array(EntrySchema).max(MAX_ENTRIES) })
  .strict();
export type Thread = z.infer<typeof ThreadSchema>;

export const TasksInfoSchema = z.object({ threads: z.array(ThreadSchema) }).strict();
export type TasksInfo = z.infer<typeof TasksInfoSchema>;

// ---------------------------------------------------------------- requests over IPC

export const TaskCreateSchema = z
  .object({ text: z.string().max(MAX_REQUEST), mode: TaskModeSchema, attachments: AttachmentsSchema })
  .strict();
export type TaskCreate = z.infer<typeof TaskCreateSchema>;

export const TaskRequestSchema = TaskCreateSchema.extend({ thread: ThreadIdSchema }).strict();
export type TaskRequest = z.infer<typeof TaskRequestSchema>;

export const PlanRefSchema = z.object({ thread: ThreadIdSchema, plan: EntryIdSchema }).strict();
export type PlanRef = z.infer<typeof PlanRefSchema>;

export const TaskEditSchema = z.object({ thread: ThreadIdSchema, request: EntryIdSchema, text: z.string().max(MAX_REQUEST) }).strict();
export type TaskEdit = z.infer<typeof TaskEditSchema>;

export const PlanCloudSchema = PlanRefSchema.extend({ cloud: CloudModelSchema.nullable() }).strict();
export type PlanCloud = z.infer<typeof PlanCloudSchema>;

/** The person's answer to the plan's question: the option they chose. */
export const PlanClarifySchema = PlanRefSchema.extend({ option: z.number().int().min(0).max(3) }).strict();
export type PlanClarify = z.infer<typeof PlanClarifySchema>;

export const TaskStartSchema = PlanRefSchema.extend({
  workflow: z.string().min(1).max(200),
  inputs: z.record(z.string(), z.unknown()),
  mode: z.enum(['run', 'dry_run']),
}).strict();
export type TaskStart = z.infer<typeof TaskStartSchema>;

export const TaskMessageSchema = z.object({ thread: ThreadIdSchema, runId: RunIdSchema, text: z.string().min(1).max(MAX_MESSAGE) }).strict();
export type TaskMessage = z.infer<typeof TaskMessageSchema>;

export const TaskAskSchema = z.object({ thread: ThreadIdSchema, runId: RunIdSchema, question: z.string().min(1).max(MAX_QUESTION) }).strict();
export type TaskAsk = z.infer<typeof TaskAskSchema>;

/** The person's answer to a question a run asked (PERSON.md), or declining it. */
export const TaskAnswerSchema = z
  .object({
    runId: RunIdSchema,
    node: NodePathSchema,
    argsHash: ArgsHashSchema,
    answer: z.unknown().optional(),
    decline: z.object({ note: z.string().max(2000) }).strict().optional(),
  })
  .strict()
  .refine((a) => (a.answer === undefined) !== (a.decline === undefined), { message: 'an answer or a decline' });
export type TaskAnswer = z.infer<typeof TaskAnswerSchema>;

/** A credential card: the key is saved (OS key store, the policy's [keys.<name>]), handed to the engine, then named in the answer. */
export const TaskCredentialSchema = z
  .object({ runId: RunIdSchema, node: NodePathSchema, argsHash: ArgsHashSchema, secret: z.string().min(1).max(8192) })
  .strict();
export type TaskCredential = z.infer<typeof TaskCredentialSchema>;

export const RunRefSchema = z.object({ runId: RunIdSchema }).strict();

/** A dev server or other long-running command a task started (process.start, engine GET /v1/processes). */
export const ProcessIdSchema = z.string().regex(/^p[0-9a-f]{8}$/);
export const ProcessRefSchema = z.object({ id: ProcessIdSchema }).strict();
export const TaskProcessSchema = z
  .object({
    id: ProcessIdSchema,
    command: z.string(),
    cwd: z.string(),
    runId: z.string(),
    /** `host`, or the container it runs in. */
    where: z.string(),
    status: z.enum(['running', 'exited']),
    exitCode: z.number().int().nullable(),
    /** The local addresses its output named (http://localhost:5173/ and the like). */
    urls: z.array(z.string()),
    started: z.string(),
    /** Who stopped it: the person (`person`), the task's cancel (`cancel`), or the engine stopping (`engine`). */
    stoppedBy: z.string().nullable(),
    lines: z.number().int(),
    /** The end of its output, when asked for. */
    output: z.string().optional(),
  })
  .strict();
export type TaskProcess = z.infer<typeof TaskProcessSchema>;
export const LocalAddressSchema = z.object({ url: z.string().min(1).max(2048) }).strict();
export const RunContinueSchema = z.object({ runId: RunIdSchema, force: z.boolean() }).strict();

export const PickFilesSchema = z.object({ extensions: z.array(z.string().regex(/^\.?[A-Za-z0-9]{1,16}$/)).max(20).optional(), multiple: z.boolean() }).strict();
export type PickFiles = z.infer<typeof PickFilesSchema>;

/** Paths of files dropped on the window, as the preload script read them from the File objects. */
export const OfferPathsSchema = z.array(PathSchema).max(MAX_ATTACHED_FILES);

/** The first line of a request, as a thread's title. */
export function titleOf(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** The latest entry of a kind, for a request or a run. */
export function planOf(thread: Thread, request: string): PlanEntry | undefined {
  return thread.entries.find((e): e is PlanEntry => e.kind === 'plan' && e.request === request);
}

export function runsOf(thread: Thread, plan: string): RunEntry[] {
  return thread.entries.filter((e): e is RunEntry => e.kind === 'run' && e.plan === plan);
}

/** The thread's latest real or dry run: what the composer writes to, or asks about. */
export function lastRun(thread: Thread): RunEntry | undefined {
  for (let i = thread.entries.length - 1; i >= 0; i -= 1) {
    const e = thread.entries[i];
    if (e?.kind === 'run') return e;
  }
  return undefined;
}

/** The thread's latest request and its plan: a new request starts a new task. */
export function lastRequest(thread: Thread): RequestEntry | undefined {
  for (let i = thread.entries.length - 1; i >= 0; i -= 1) {
    const e = thread.entries[i];
    if (e?.kind === 'request') return e;
  }
  return undefined;
}
