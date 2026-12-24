// The Node IPC link with the Workspace editor server (the Theia backend). The editor side of
// these definitions is editor/ael-theia/src/common/host-protocol.ts; keep the two in step.
//
// The editor server runs the person's terminals, tasks and VS Code extensions, so the main
// process treats everything it sends as untrusted input: each message is parsed against these
// schemas, and anything else is dropped.
import { z } from 'zod';

/** The engine as the editor may use it: its URL and the editor token. */
export interface EngineAccess {
  url: string;
  token: string;
}

export type HostMessage =
  | { type: 'ael:config'; token: string; port: number; engine: EngineAccess | null }
  | { type: 'ael:engine'; engine: EngineAccess | null }
  | { type: 'ael:secrets-reply'; id: number; ok: true; value: unknown }
  | { type: 'ael:secrets-reply'; id: number; ok: false; error: string }
  | { type: 'ael:processes'; id: number }
  | { type: 'ael:reveal-terminal'; terminalId: number };

export const COOKIE_NAME = 'ael-workspace';

/** Secrets limits: one VS Code extension secret is small (tokens, keys). */
export const MAX_SECRET_FIELD = 1024;
export const MAX_SECRET_VALUE = 64 * 1024;

const field = z.string().min(1).max(MAX_SECRET_FIELD);

export const SecretsOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set'), service: field, account: field, password: z.string().min(1).max(MAX_SECRET_VALUE) }).strict(),
  z.object({ op: z.literal('get'), service: field, account: field }).strict(),
  z.object({ op: z.literal('delete'), service: field, account: field }).strict(),
  z.object({ op: z.literal('find'), service: field }).strict(),
  z.object({ op: z.literal('credentials'), service: field }).strict(),
  z.object({ op: z.literal('keys'), service: field }).strict(),
]);
export type SecretsOp = z.infer<typeof SecretsOpSchema>;

const id = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/**
 * Chromium may connect to `localhost` over IPv6 first, so the server also listens on [::1]:<port>
 * ('bound'), or reports that the machine has no IPv6 loopback ('none'), or that something else
 * already listens there ('in-use': the app must not load the editor from that port).
 */
const ReadySchema = z
  .object({ type: z.literal('ael:ready'), port: z.number().int().min(1024).max(65535), ipv6: z.enum(['bound', 'none', 'in-use']) })
  .strict();
const OpenSchema = z.discriminatedUnion('target', [
  z.object({ type: z.literal('ael:open'), target: z.literal('approvals') }).strict(),
  z.object({ type: z.literal('ael:open'), target: z.literal('workflow'), path: z.string().min(1).max(4096) }).strict(),
]);

/** The terminals and tasks the editor runs: Theia's id for each, and its OS process id. */
export const MAX_PROCESSES = 256;
const ProcessesReplySchema = z
  .object({
    type: z.literal('ael:processes-reply'),
    id,
    processes: z
      .array(z.object({ terminalId: id, pid: z.number().int().positive().max(2 ** 32) }).strict())
      .max(MAX_PROCESSES),
  })
  .strict();
export type EditorProcess = z.infer<typeof ProcessesReplySchema>['processes'][number];

export type EditorMessage =
  | z.infer<typeof ReadySchema>
  | ({ type: 'ael:secrets'; id: number } & SecretsOp)
  | z.infer<typeof OpenSchema>
  | z.infer<typeof ProcessesReplySchema>;
export type OpenTarget = Extract<EditorMessage, { type: 'ael:open' }>;

/** A message from the editor server, or null if it is not one we know. */
export function parseEditorMessage(raw: unknown): EditorMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const type = (raw as { type?: unknown }).type;
  if (type === 'ael:ready') return ReadySchema.safeParse(raw).data ?? null;
  if (type === 'ael:open') return OpenSchema.safeParse(raw).data ?? null;
  if (type === 'ael:processes-reply') return ProcessesReplySchema.safeParse(raw).data ?? null;
  if (type === 'ael:secrets') {
    const { type: _type, id: rawId, ...op } = raw as Record<string, unknown>;
    const parsedId = id.safeParse(rawId);
    const parsedOp = SecretsOpSchema.safeParse(op);
    if (!parsedId.success || !parsedOp.success) return null;
    return { type: 'ael:secrets', id: parsedId.data, ...parsedOp.data };
  }
  return null;
}
