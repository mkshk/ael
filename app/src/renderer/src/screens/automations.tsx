// The Automations screen (docs/decisions/0014-integrations-and-triggers.md, items 7–13): workflows that run
// on a schedule, for each new file in a folder, when a webhook is called, or for each new message. Every
// change goes through the main process with a click; a webhook's token is shown once, when it is made.
import { getRouteApi, Link } from '@tanstack/react-router';
import { CalendarClock, CircleCheck, FileCode, FolderInput, Mail, Pause, Pencil, Play, Plus, ShieldCheck, Trash2, TriangleAlert, Webhook, X, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Page } from '../components/page';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { StatusBadge } from '../components/status-badge';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { t, tn, type MessageKey } from '../i18n';
import {
  useAutomationsInfo,
  useChooseWatchFolder,
  useChooseWorkflow,
  useInspectWorkflow,
  useOpenAtLogin,
  usePauseAutomations,
  useRemoveAutomation,
  useRunAutomation,
  useSaveAutomation,
  useUpdateAutomation,
} from '../lib/automations';
import { useEngineReady } from '../lib/engine';
import { dateTime } from '../lib/format';
import { TriggerKindSchema, TriggerSaveSchema, TRIGGER_NAME, type TriggerKind, type TriggerSummary, type WorkflowFile } from '../../../shared/automations';
import { RunStatusSchema } from '../../../shared/views';

const route = getRouteApi('/automations');

const KIND_ICONS: Record<TriggerKind, LucideIcon> = { schedule: CalendarClock, folder: FolderInput, webhook: Webhook, mail: Mail };

/** Schedules most people want, as cron expressions (minute hour day-of-month month day-of-week). */
const PRESETS: { cron: string; label: MessageKey }[] = [
  { cron: '0 * * * *', label: 'automations.preset.hourly' },
  { cron: '0 8 * * *', label: 'automations.preset.daily' },
  { cron: '0 9 * * 1-5', label: 'automations.preset.weekdays' },
  { cron: '0 9 * * 1', label: 'automations.preset.weekly' },
  { cron: '0 9 1 * *', label: 'automations.preset.monthly' },
];

const basename = (file: string): string => file.split(/[\\/]/).pop() ?? file;

/** A typed input value: JSON when it parses (numbers, true, lists), else the text itself. */
export function inputValue(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  if (/^(-?\d+(\.\d+)?|true|false|\[.*\]|\{.*\})$/s.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return text;
    }
  }
  return text;
}

function shown(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function Summary({ trigger }: { trigger: TriggerSummary }): React.JSX.Element {
  switch (trigger.kind) {
    case 'schedule':
      return (
        <>
          {t('automations.when.schedule', { cron: trigger.schedule ?? '' })}
          {trigger.next && <> · {t('automations.next', { when: dateTime(trigger.next) })}</>}
        </>
      );
    case 'folder':
      return <>{t('automations.when.folder', { folder: trigger.folder ?? '', pattern: trigger.pattern ?? '*' })}</>;
    case 'webhook':
      return (
        <>
          {t('automations.when.webhook')} <code className="select-all">{trigger.url}</code>
        </>
      );
    case 'mail':
      return <>{t('automations.when.mail', { account: trigger.mail?.account ?? '', folder: trigger.mail?.folder ?? 'INBOX' })}</>;
  }
}

function TriggerItem({ trigger, onEdit }: { trigger: TriggerSummary; onEdit(): void }): React.JSX.Element {
  const update = useUpdateAutomation();
  const run = useRunAutomation();
  const remove = useRemoveAutomation();
  const Icon = KIND_ICONS[trigger.kind];
  const status = trigger.lastRun ? RunStatusSchema.safeParse(trigger.lastRun.status) : null;
  const error = errorText(update.error) ?? errorText(run.error) ?? errorText(remove.error);
  return (
    <li className="border-t border-line first:border-t-0" data-testid="automation" data-name={trigger.name} data-kind={trigger.kind} data-on={trigger.on}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
        <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-fg-muted" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {trigger.name}
            {!trigger.on && <Badge tone="neutral">{t('automations.off')}</Badge>}
          </p>
          <p className="text-sm">
            <Summary trigger={trigger} />
          </p>
          <p className="flex flex-wrap items-center gap-1.5 text-sm text-fg-muted">
            <FileCode aria-hidden="true" className="size-3.5" />
            <span title={trigger.workflow}>{basename(trigger.workflow)}</span>
            {trigger.entry && <span>({trigger.entry})</span>}
            {Object.keys(trigger.inputs).length > 0 && (
              <span className="truncate">
                · {Object.entries(trigger.inputs)
                  .map(([k, v]) => `${k} = ${shown(v)}`)
                  .join(', ')}
              </span>
            )}
          </p>
          <p className="flex flex-wrap items-center gap-2 text-sm text-fg-muted" data-testid="automation-history">
            {trigger.lastFired ? tn('automations.fired', trigger.fired, { when: dateTime(trigger.lastFired) }) : t('automations.neverFired')}
            {trigger.lastRun && status?.success && (
              <Link to="/runs/$runId" params={{ runId: trigger.lastRun.id }} className="inline-flex items-center gap-1 text-accent-text underline underline-offset-2" data-testid="automation-last-run">
                <StatusBadge state={status.data} />
              </Link>
            )}
            {trigger.skipped.length > 0 && <span title={trigger.skipped.join('\n')}>{tn('automations.skipped', trigger.skipped.length)}</span>}
            {trigger.missed.length > 0 && <span title={trigger.missed.join('\n')}>{tn('automations.missed', trigger.missed.length)}</span>}
          </p>
          {trigger.problem && (
            <p className="mt-1 inline-flex items-start gap-1.5 text-sm text-warning" data-testid="automation-problem">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {trigger.problem}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {trigger.changed && (
            <Button size="sm" variant="primary" onClick={() => update.mutate({ name: trigger.name, confirm: true })} disabled={update.isPending} data-testid="automation-confirm">
              <ShieldCheck aria-hidden="true" />
              {t('automations.confirm')}
            </Button>
          )}
          {(trigger.kind === 'schedule' || trigger.kind === 'webhook') && (
            <Button size="sm" onClick={() => run.mutate(trigger.name)} disabled={run.isPending || trigger.changed} data-testid="automation-run">
              <Play aria-hidden="true" />
              {t('automations.runNow')}
            </Button>
          )}
          <Button size="sm" onClick={() => update.mutate({ name: trigger.name, on: !trigger.on })} disabled={update.isPending} data-testid="automation-toggle">
            {trigger.on ? t('automations.turnOff') : t('automations.turnOn')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t('automations.edit', { name: trigger.name })}>
            <Pencil aria-hidden="true" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => remove.mutate(trigger.name)} disabled={remove.isPending} aria-label={t('automations.remove', { name: trigger.name })} data-testid="automation-remove">
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </div>
      {run.data && (
        <p className="px-4 pb-2 text-sm text-fg-muted" role="status" data-testid="automation-started">
          {t('automations.started')}{' '}
          <Link to="/runs/$runId" params={{ runId: run.data.runId }} className="text-accent-text underline underline-offset-2">
            {t('automations.openRun')}
          </Link>
        </p>
      )}
      {error && (
        <p role="alert" className="px-4 pb-2 text-sm text-danger" data-testid="automation-error">
          {error}
        </p>
      )}
    </li>
  );
}

interface Draft {
  name: string;
  kind: TriggerKind;
  on: boolean;
  workflow: string;
  entry: string;
  inputs: Record<string, string>;
  input: string;
  schedule: string;
  folder: string;
  pattern: string;
  recursive: boolean;
  account: string;
  mailbox: string;
}

/** What a pack suggests (Packs → "Set up"): the form opens with it filled in. */
export interface Prefill {
  name?: string | undefined;
  kind?: TriggerKind | undefined;
  workflow?: string | undefined;
  entry?: string | undefined;
  schedule?: string | undefined;
  pattern?: string | undefined;
  input?: string | undefined;
}

function draftOf(trigger: TriggerSummary | null, prefill: Prefill = {}): Draft {
  const base: Draft = {
    name: trigger?.name ?? '',
    kind: trigger?.kind ?? 'schedule',
    on: trigger?.on ?? true,
    workflow: trigger?.workflow ?? '',
    entry: trigger?.entry ?? '',
    inputs: Object.fromEntries(Object.entries(trigger?.inputs ?? {}).map(([k, v]) => [k, shown(v)])),
    input: trigger?.input ?? '',
    schedule: trigger?.schedule ?? '0 8 * * *',
    folder: trigger?.folder ?? '',
    pattern: trigger?.pattern ?? '*',
    recursive: trigger?.recursive ?? false,
    account: trigger?.mail?.account ?? '',
    mailbox: trigger?.mail?.folder ?? 'INBOX',
  };
  if (trigger) return base;
  return {
    ...base,
    ...(prefill.name ? { name: prefill.name } : {}),
    ...(prefill.kind ? { kind: prefill.kind } : {}),
    ...(prefill.workflow ? { workflow: prefill.workflow } : {}),
    ...(prefill.entry ? { entry: prefill.entry } : {}),
    ...(prefill.schedule ? { schedule: prefill.schedule } : {}),
    ...(prefill.pattern ? { pattern: prefill.pattern } : {}),
    ...(prefill.input ? { input: prefill.input } : {}),
  };
}

function AutomationForm({ current, prefill, mailAccounts, onDone, onToken }: { current: TriggerSummary | null; prefill?: Prefill; mailAccounts: string[]; onDone(): void; onToken(token: { name: string; token: string }): void }): React.JSX.Element {
  const [draft, setDraft] = useState<Draft>(() => draftOf(current, prefill));
  const [file, setFile] = useState<WorkflowFile | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const [newToken, setNewToken] = useState(false);
  const chooseWorkflow = useChooseWorkflow();
  const inspect = useInspectWorkflow();
  const chooseFolder = useChooseWatchFolder();
  const save = useSaveAutomation();
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft((d) => ({ ...d, [key]: value }));

  const look = (path: string): void =>
    inspect.mutate(path, {
      onSuccess: (found) => {
        setFile(found);
        setDraft((d) => ({ ...d, workflow: found.path, entry: found.workflows.some((w) => w.name === d.entry) ? d.entry : (found.workflows[0]?.name ?? '') }));
      },
    });
  // A pack's suggestion names its workflow file: read its inputs once, as "Choose" would.
  const looked = useRef(false);
  useEffect(() => {
    if (looked.current || current || !prefill?.workflow) return;
    looked.current = true;
    look(prefill.workflow);
  }, []);
  const workflow = file?.workflows.find((w) => w.name === draft.entry) ?? file?.workflows[0];
  const takesInput = draft.kind === 'folder' || draft.kind === 'mail';
  const fixable = (workflow?.inputs ?? []).filter((i) => !(takesInput && i.name === draft.input));

  const submit = (): void => {
    setInvalid(null);
    const inputs: Record<string, unknown> = {};
    for (const [name, text] of Object.entries(draft.inputs)) if (text.trim() !== '' && fixable.some((i) => i.name === name)) inputs[name] = inputValue(text);
    const parsed = TriggerSaveSchema.safeParse({
      name: draft.name.trim(),
      kind: draft.kind,
      on: draft.on,
      workflow: draft.workflow,
      ...(draft.entry && (file?.workflows.length ?? 0) > 1 ? { entry: draft.entry } : current?.entry ? { entry: draft.entry } : {}),
      inputs: file ? inputs : Object.fromEntries(Object.entries(draft.inputs).map(([k, v]) => [k, inputValue(v)])),
      ...(takesInput && draft.input ? { input: draft.input } : {}),
      ...(draft.kind === 'schedule' ? { schedule: draft.schedule.trim() } : {}),
      ...(draft.kind === 'folder' ? { folder: draft.folder, pattern: draft.pattern.trim() || '*', recursive: draft.recursive } : {}),
      ...(draft.kind === 'mail' ? { account: draft.account, mailbox: draft.mailbox.trim() || 'INBOX' } : {}),
    });
    if (!parsed.success) {
      setInvalid(t('automations.invalid'));
      return;
    }
    save.mutate(
      { trigger: parsed.data, newToken },
      {
        onSuccess: (saved) => {
          if (saved.token) onToken({ name: parsed.data.name, token: saved.token });
          onDone();
        },
      },
    );
  };

  return (
    <form
      className="border-t border-line"
      aria-label={current ? t('automations.edit', { name: current.name }) : t('automations.add')}
      data-testid="automation-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h3 className="px-4 pt-3 font-semibold">{current ? t('automations.edit', { name: current.name }) : t('automations.add')}</h3>
      <Row label={t('automations.name')}>
        <Input className="w-48" aria-label={t('automations.name')} value={draft.name} disabled={!!current} onChange={(e) => set('name', e.target.value.toLowerCase())} placeholder="morning-report" data-testid="automation-name" />
      </Row>
      <Row label={t('automations.kind')}>
        <select aria-label={t('automations.kind')} className={selectClass} value={draft.kind} disabled={!!current} onChange={(e) => set('kind', TriggerKindSchema.parse(e.target.value))} data-testid="automation-kind">
          {TriggerKindSchema.options.map((kind) => (
            <option key={kind} value={kind}>
              {t(`automations.kind.${kind}`)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t('automations.workflow')}>
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 truncate text-sm" data-testid="automation-workflow">
              {draft.workflow || t('automations.noWorkflow')}
            </code>
            <Button type="button" size="sm" onClick={() => chooseWorkflow.mutate(undefined, { onSuccess: (path) => path && look(path) })} data-testid="automation-choose-workflow">
              {t('automations.chooseWorkflow')}
            </Button>
            {current && !file && (
              <Button type="button" size="sm" variant="ghost" onClick={() => look(draft.workflow)}>
                {t('automations.readInputs')}
              </Button>
            )}
          </div>
          {file && file.workflows.length > 1 && (
            <select aria-label={t('automations.entry')} className={selectClass} value={draft.entry} onChange={(e) => set('entry', e.target.value)} data-testid="automation-entry">
              {file.workflows.map((w) => (
                <option key={w.name} value={w.name}>
                  {w.name}
                </option>
              ))}
            </select>
          )}
          <p className="text-sm text-fg-muted">{t('automations.workflowHelp')}</p>
        </div>
      </Row>

      {draft.kind === 'schedule' && (
        <Row label={t('automations.schedule')}>
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input className="w-40 font-mono" aria-label={t('automations.schedule')} value={draft.schedule} onChange={(e) => set('schedule', e.target.value)} data-testid="automation-schedule" />
              <select aria-label={t('automations.presets')} className={selectClass} value={PRESETS.find((p) => p.cron === draft.schedule.trim())?.cron ?? ''} onChange={(e) => e.target.value && set('schedule', e.target.value)} data-testid="automation-preset">
                <option value="">{t('automations.presets')}</option>
                {PRESETS.map((p) => (
                  <option key={p.cron} value={p.cron}>
                    {t(p.label)}
                  </option>
                ))}
              </select>
            </div>
            <p className="text-sm text-fg-muted">{t('automations.scheduleHelp')}</p>
          </div>
        </Row>
      )}

      {draft.kind === 'folder' && (
        <>
          <Row label={t('automations.folder')}>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 truncate text-sm" data-testid="automation-folder">
                {draft.folder || t('automations.noFolder')}
              </code>
              <Button type="button" size="sm" onClick={() => chooseFolder.mutate(undefined, { onSuccess: (path) => path && set('folder', path) })} data-testid="automation-choose-folder">
                {t('automations.chooseFolder')}
              </Button>
            </div>
          </Row>
          <Row label={t('automations.pattern')}>
            <div className="flex flex-wrap items-center gap-3">
              <Input className="w-32 font-mono" aria-label={t('automations.pattern')} value={draft.pattern} onChange={(e) => set('pattern', e.target.value)} placeholder="*.pdf" data-testid="automation-pattern" />
              <label className="inline-flex items-center gap-2 text-sm">
                <input type="checkbox" checked={draft.recursive} onChange={(e) => set('recursive', e.target.checked)} />
                {t('automations.recursive')}
              </label>
            </div>
          </Row>
        </>
      )}

      {draft.kind === 'mail' && (
        <Row label={t('automations.account')}>
          {mailAccounts.length === 0 ? (
            <p className="text-sm text-fg-muted">
              {t('automations.noMailAccounts')}{' '}
              <Link to="/settings" hash="accounts" className="text-accent-text underline underline-offset-2">
                {t('automations.addAccount')}
              </Link>
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label={t('automations.account')} className={selectClass} value={draft.account} onChange={(e) => set('account', e.target.value)} data-testid="automation-account">
                <option value="">{t('automations.chooseAccount')}</option>
                {mailAccounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
              <Input className="w-32" aria-label={t('automations.mailbox')} value={draft.mailbox} onChange={(e) => set('mailbox', e.target.value)} placeholder="INBOX" data-testid="automation-mailbox" />
            </div>
          )}
        </Row>
      )}

      {takesInput && (
        <Row label={draft.kind === 'folder' ? t('automations.inputFile') : t('automations.inputMessage')}>
          {workflow ? (
            <select aria-label={t('automations.input')} className={selectClass} value={draft.input} onChange={(e) => set('input', e.target.value)} data-testid="automation-input">
              <option value="">{t('automations.chooseInput')}</option>
              {workflow.inputs.map((i) => (
                <option key={i.name} value={i.name}>
                  {i.name} ({i.type})
                </option>
              ))}
            </select>
          ) : (
            <Input className="w-40 font-mono" aria-label={t('automations.input')} value={draft.input} onChange={(e) => set('input', e.target.value)} data-testid="automation-input" />
          )}
        </Row>
      )}

      {(file ? fixable : Object.keys(draft.inputs).map((name) => ({ name, type: '', required: false }))).map((input) => (
        <Row key={input.name} label={input.name}>
          <div className="flex flex-col gap-1">
            <Input
              className="w-72"
              aria-label={t('automations.inputValue', { name: input.name })}
              value={draft.inputs[input.name] ?? ''}
              onChange={(e) => set('inputs', { ...draft.inputs, [input.name]: e.target.value })}
              placeholder={input.required ? t('automations.required') : t('automations.optional')}
              data-testid="automation-input-value"
              data-input={input.name}
            />
            {input.type && <span className="text-xs text-fg-subtle">{input.type}</span>}
          </div>
        </Row>
      ))}

      {current?.kind === 'webhook' && (
        <Row label={t('automations.token')}>
          <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={newToken} onChange={(e) => setNewToken(e.target.checked)} data-testid="automation-new-token" />
            {t('automations.newToken')}
          </label>
        </Row>
      )}

      {(invalid ?? errorText(save.error) ?? errorText(inspect.error) ?? errorText(chooseWorkflow.error)) && (
        <p role="alert" className="px-4 py-2 text-sm text-danger" data-testid="automation-form-error">
          {invalid ?? errorText(save.error) ?? errorText(inspect.error) ?? errorText(chooseWorkflow.error)}
        </p>
      )}
      <div className="flex gap-2 px-4 py-3">
        <Button type="submit" size="sm" variant="primary" disabled={save.isPending || !TRIGGER_NAME.test(draft.name) || !draft.workflow} data-testid="automation-save">
          {t('action.save')}
        </Button>
        <Button type="button" size="sm" onClick={onDone}>
          {t('action.cancel')}
        </Button>
      </div>
    </form>
  );
}

function TokenNotice({ token, url, onClose }: { token: string; url: string; onClose(): void }): React.JSX.Element {
  return (
    <div role="status" className="flex flex-col gap-2 border-t border-line bg-success-subtle px-4 py-3" data-testid="automation-token">
      <p className="flex items-center gap-2 font-medium">
        <CircleCheck aria-hidden="true" className="size-4 text-success" />
        {t('automations.tokenTitle')}
      </p>
      <p className="text-sm">{t('automations.tokenBody')}</p>
      <code className="text-sm break-all select-all" data-testid="automation-token-value">
        {token}
      </code>
      <p className="text-sm text-fg-muted">{t('automations.tokenUse')}</p>
      <code className="text-xs break-all select-all">{`curl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{}' ${url}`}</code>
      <div>
        <Button size="sm" onClick={onClose} data-testid="automation-token-done">
          <X aria-hidden="true" />
          {t('automations.tokenDone')}
        </Button>
      </div>
    </div>
  );
}

export function AutomationsScreen(): React.JSX.Element {
  const info = useAutomationsInfo();
  const ready = useEngineReady();
  const pause = usePauseAutomations();
  const login = useOpenAtLogin();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [prefill] = useState<Prefill | undefined>(() => (search.workflow ? search : undefined));
  const [editing, setEditing] = useState<TriggerSummary | 'new' | null>(() => (search.workflow ? 'new' : null));
  // The suggestion is used once: take it out of the address.
  useEffect(() => {
    if (search.workflow) void navigate({ search: {}, replace: true });
  }, [search.workflow, navigate]);
  const [token, setToken] = useState<{ name: string; token: string } | null>(null);
  const data = info.data;
  const anyOn = data?.triggers.some((x) => x.on) ?? false;
  return (
    <Page title={t('automations.title')}>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6" data-testid="automations-screen">
        {data?.paused && (
          <div role="status" className="flex items-center gap-3 rounded-md border border-warning bg-warning-subtle px-4 py-2 text-sm" data-testid="automations-paused">
            <Pause aria-hidden="true" className="size-4 text-warning" />
            <span className="flex-1">{t('automations.pausedBanner')}</span>
            <Button size="sm" onClick={() => pause.mutate(false)} disabled={pause.isPending} data-testid="automations-resume">
              {t('automations.resume')}
            </Button>
          </div>
        )}
        <Card aria-labelledby="automations-list">
          <CardHeader
            id="automations-list"
            title={t('automations.list')}
            actions={
              <div className="flex gap-2">
                {!data?.paused && anyOn && (
                  <Button size="sm" onClick={() => pause.mutate(true)} disabled={pause.isPending} data-testid="automations-pause">
                    <Pause aria-hidden="true" />
                    {t('automations.pause')}
                  </Button>
                )}
                <Button size="sm" variant="primary" onClick={() => setEditing('new')} disabled={!ready || editing !== null} data-testid="automation-add">
                  <Plus aria-hidden="true" />
                  {t('automations.add')}
                </Button>
              </div>
            }
          />
          <p className="px-4 pt-3 text-sm text-fg-muted">{t('automations.intro')}</p>
          {data?.problem && (
            <p role="alert" className="px-4 py-2 text-sm text-danger" data-testid="automations-problem">
              {data.problem}
            </p>
          )}
          {data && data.triggers.length === 0 && editing === null && (
            <p className="px-4 py-3 text-sm text-fg-muted" data-testid="automations-empty">
              {t('automations.none')}
            </p>
          )}
          <ul className="flex flex-col">
            {data?.triggers.map((trigger) => (
              <TriggerItem key={trigger.name} trigger={trigger} onEdit={() => setEditing(trigger)} />
            ))}
          </ul>
          {token && <TokenNotice token={token.token} url={`http://127.0.0.1:${data?.webhookPort ?? 47100}/hooks/${token.name}`} onClose={() => setToken(null)} />}
          {editing !== null && <AutomationForm current={editing === 'new' ? null : editing} {...(editing === 'new' && prefill ? { prefill } : {})} mailAccounts={data?.mailAccounts ?? []} onDone={() => setEditing(null)} onToken={setToken} />}
          {(errorText(pause.error) ?? errorText(login.error)) && (
            <p role="alert" className="px-4 py-2 text-sm text-danger">
              {errorText(pause.error) ?? errorText(login.error)}
            </p>
          )}
        </Card>
        <Card aria-labelledby="automations-background">
          <CardHeader id="automations-background" title={t('automations.background')} />
          <p className="px-4 pt-3 text-sm text-fg-muted">{t('automations.backgroundHelp')}</p>
          <Row label={t('automations.atLogin')}>
            <label className="inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={data?.openAtLogin ?? false} disabled={!data || login.isPending} onChange={(e) => login.mutate(e.target.checked)} data-testid="automations-at-login" />
              {t('automations.atLoginLabel')}
            </label>
          </Row>
        </Card>
      </div>
    </Page>
  );
}
