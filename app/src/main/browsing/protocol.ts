// The engine's browser jobs (engine/src/ael/browsing.py, decision 0024), checked like any input: the engine is
// trusted, but a job that does not match is refused rather than guessed at.
import { z } from 'zod';

const Ref = z.string().regex(/^e\d{1,5}$/);
const TabId = z.string().regex(/^t\d{1,4}$/);
const RunId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const RulesSchema = z.object({
  gate: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  cookie_hosts: z.array(z.object({ host: z.string().max(253), subdomains: z.boolean() })).max(50),
  private_hosts: z.array(z.string().max(260)).max(50),
  denied_hosts: z.array(z.string().max(253)).max(20),
});
export type Rules = z.infer<typeof RulesSchema>;

const base = { id: z.string().min(1).max(64), run_id: RunId, rules: RulesSchema };
const tab = TabId.nullable().optional();

const Field = z.object({ ref: Ref, value: z.string().max(20_000), expect: z.string().max(128).nullable().optional() });

export const BrowsingJobSchema = z.discriminatedUnion('op', [
  z.object({ ...base, op: z.literal('navigate'), tab, url: z.string().min(1).max(8192), new_tab: z.boolean() }),
  z.object({ ...base, op: z.literal('history'), tab, direction: z.enum(['back', 'forward', 'reload']) }),
  z.object({ ...base, op: z.literal('snapshot'), tab, max_chars: z.number().int().min(100).max(40_000), filter: z.string().max(200).nullable() }),
  z.object({ ...base, op: z.literal('read'), tab, ref: Ref.nullable(), max_chars: z.number().int().min(100).max(40_000) }),
  z.object({ ...base, op: z.literal('inspect'), tab, ref: Ref.nullable() }),
  z.object({
    ...base,
    op: z.literal('act'),
    tab,
    action: z.enum(['click', 'type', 'fill', 'select', 'check', 'press', 'hover', 'scroll', 'upload']),
    ref: Ref.nullable(),
    expect: z.string().max(128).nullable(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    count: z.number().int().min(1).max(3).optional(),
    text: z.string().max(20_000).optional(),
    clear: z.boolean().optional(),
    submit: z.boolean().optional(),
    values: z.array(z.string().max(500)).max(50).optional(),
    checked: z.boolean().optional(),
    keys: z.array(z.string().min(1).max(20)).min(1).max(5).optional(),
    direction: z.enum(['up', 'down', 'left', 'right']).optional(),
    amount: z.number().int().min(1).max(20).optional(),
    files: z.array(z.string().max(4096)).max(10).optional(),
    fields: z.array(Field).max(30).optional(),
  }),
  z.object({
    ...base,
    op: z.literal('wait'),
    tab,
    text: z.string().max(500).nullable(),
    ref: Ref.nullable(),
    url: z.string().max(2000).nullable(),
    gone: z.boolean(),
    timeout_ms: z.number().int().min(100).max(60_000),
  }),
  z.object({ ...base, op: z.literal('tabs') }),
  z.object({ ...base, op: z.literal('switch_tab'), tab: TabId }),
  z.object({ ...base, op: z.literal('close_tab'), tab: TabId }),
  z.object({ ...base, op: z.literal('close') }),
  z.object({ ...base, op: z.literal('screenshot'), tab, dir: z.string().max(4096).nullable(), full_page: z.boolean(), inline: z.object({ longest: z.number().int().min(100).max(4096) }).nullable() }),
  z.object({
    ...base,
    op: z.literal('download'),
    tab,
    ref: Ref.nullable(),
    url: z.string().max(8192).nullable(),
    expect: z.string().max(128).nullable(),
    dir: z.string().min(1).max(4096),
    timeout_ms: z.number().int().min(1000).max(600_000),
  }),
  z.object({ ...base, op: z.literal('handoff'), node: z.string().min(1).max(500), args_hash: z.string().min(1).max(128), reason: z.string().max(500), url: z.string().max(8192).nullable().optional() }),
  z.object({ id: z.string().min(1).max(64), run_id: RunId, op: z.literal('end') }),
]);
export type BrowsingJob = z.infer<typeof BrowsingJobSchema>;
export type Act = Extract<BrowsingJob, { op: 'act' }>;

export const ERROR_CODES = new Set(['not_found', 'changed', 'no_window', 'no_tab', 'blocked', 'taken_over', 'refused', 'not_editable', 'timeout', 'failed', 'gone', 'closed', 'unsupported']);

export interface JobError {
  code: string;
  message: string;
}

/** Whether a host is one of the run's (for its cookies): the host itself, or with subdomains a host under it. */
export function cookieHost(host: string, rules: Pick<Rules, 'cookie_hosts'>): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return rules.cookie_hosts.some((c) => h === c.host || (c.subdomains && h.endsWith(`.${c.host}`)));
}

/** Whether no tool may touch this host whatever the grants (LinkedIn): the engine's list, and the app's own copy. */
export function deniedHost(host: string, denied: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return [...new Set([...denied, 'linkedin.com', 'lnkd.in', 'licdn.com'])].some((d) => h === d || h.endsWith(`.${d}`));
}
