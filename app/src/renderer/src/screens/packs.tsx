// The Packs screen (engine/docs/PACKS.md; docs/decisions/0015, items 2 and 4–8): installed packs with
// their workflows and suggested automations, the app's built-in packs, the publishers the person trusts,
// and the local tables packs keep (Tables). Importing a pack shows what it asks for; the person picks
// what to grant, and one click installs it and writes the grant. A pack never grants itself anything.
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import {
  CalendarClock,
  CircleCheck,
  CircleX,
  ClipboardCopy,
  Download,
  FlaskConical,
  FolderOpen,
  Package,
  PackageOpen,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  ShieldX,
  Table2,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { StartMode } from '../../../shared/editor';
import type { PackInspection, PackSummary, PermissionRequest, Signature, SuggestedAutomation, TableRow } from '../../../shared/packs';
import { EffectBadge } from '../components/effect-badge';
import { Page } from '../components/page';
import { errorText, selectClass } from '../components/settings-parts';
import { EmptyState, QueryView } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { Segmented } from '../components/ui/segmented';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { collectInputs, InputFields } from '../editor/run-dialog';
import { t, tn } from '../i18n';
import { cn } from '../lib/cn';
import { useEngineReady } from '../lib/engine';
import { bytes, dateTime } from '../lib/format';
import {
  packInput,
  useChooseForGrant,
  useDeleteRow,
  useDropTable,
  useExportTable,
  useImportPack,
  useInspectBuiltIn,
  useInspectInstalled,
  useInstallPack,
  useInstalledPack,
  usePackRun,
  usePacksInfo,
  usePackTest,
  useRemovePack,
  useSaveRow,
  useTablePage,
  useTables,
  useTrustKey,
  useUntrustKey,
} from '../lib/packs';
import { scopeText } from '../lib/scopes';

const route = getRouteApi('/packs');

// ---------------------------------------------------------------- signatures

const SIGNATURE_LOOK: Record<Signature['state'], { icon: typeof ShieldCheck; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  trusted: { icon: ShieldCheck, tone: 'success' },
  builtin: { icon: ShieldCheck, tone: 'success' },
  unknown: { icon: ShieldQuestion, tone: 'warning' },
  unsigned: { icon: ShieldAlert, tone: 'warning' },
  invalid: { icon: ShieldX, tone: 'danger' },
};

function SignatureNotice({ view, onView }: { view: PackInspection; onView(view: PackInspection): void }): React.JSX.Element {
  const sig = view.signature;
  const { icon: Icon, tone } = SIGNATURE_LOOK[sig.state];
  const [name, setName] = useState(view.publisher);
  const [key, setKey] = useState('');
  const trust = useTrustKey();
  const id = useId();
  const box = { success: 'border-success bg-success-subtle', warning: 'border-warning bg-warning-subtle', danger: 'border-danger bg-danger-subtle', neutral: 'border-line bg-panel' }[tone];
  const ink = { success: 'text-success', warning: 'text-warning', danger: 'text-danger', neutral: 'text-fg-muted' }[tone];
  return (
    <div className={cn('flex flex-col gap-2 rounded-md border px-4 py-3', box)} data-testid="pack-signature" data-state={sig.state}>
      <p className="flex items-start gap-2 font-medium">
        <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', ink)} />
        <span>
          {sig.state === 'trusted' && t('packs.signature.trusted', { publisher: sig.publisher ?? '', key: sig.keyId ?? '' })}
          {sig.state === 'builtin' && t('packs.signature.builtin')}
          {sig.state === 'unknown' && t('packs.signature.unknown', { key: sig.keyId ?? '' })}
          {sig.state === 'unsigned' && t('packs.signature.unsigned')}
          {sig.state === 'invalid' && t('packs.signature.invalid', { message: sig.message ?? '' })}
        </span>
      </p>
      {sig.state === 'trusted' && sig.trustedComment && <p className="text-sm text-fg-muted">{t('packs.signature.comment', { comment: sig.trustedComment })}</p>}
      {sig.state === 'unknown' && (
        <form
          className="flex flex-col gap-2"
          aria-label={t('packs.trust.title')}
          onSubmit={(event) => {
            event.preventDefault();
            trust.mutate({ inspection: view.inspection, publicKey: key.trim(), name: name.trim() }, { onSuccess: onView });
          }}
        >
          <p className="text-sm">{t('packs.trust.help')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`${id}-name`} className="text-sm">
              {t('packs.trust.name')}
            </label>
            <Input id={`${id}-name`} className="w-48" value={name} onChange={(e) => setName(e.target.value)} data-testid="pack-trust-name" />
            <label htmlFor={`${id}-key`} className="text-sm">
              {t('packs.trust.key')}
            </label>
            <Input id={`${id}-key`} className="w-96 font-mono text-sm" value={key} onChange={(e) => setKey(e.target.value)} placeholder="RWT…" spellCheck={false} autoComplete="off" data-testid="pack-trust-key" />
            <Button type="submit" size="sm" disabled={!key.trim() || !name.trim() || trust.isPending} data-testid="pack-trust">
              <ShieldCheck aria-hidden="true" />
              {t('packs.trust.add')}
            </Button>
          </div>
          {trust.error && (
            <p role="alert" className="text-sm text-danger" data-testid="pack-trust-error">
              {errorText(trust.error)}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- the grant form

interface Choice {
  on: boolean;
  /** fixed, folder, file and account: the values; host and text: what is typed, in `text`. */
  values: string[];
  text: string;
}

function initialChoices(view: PackInspection): Record<string, Choice> {
  const out: Record<string, Choice> = {};
  for (const request of view.permissions) {
    const before = view.grant?.permissions[request.scope];
    const on = !request.optional || before !== undefined;
    switch (request.kind) {
      case 'fixed':
        out[request.scope] = { on, values: request.values ?? [], text: '' };
        break;
      case 'account': {
        const value = before?.find((v) => request.accounts.includes(v)) ?? (request.accounts.length === 1 ? request.accounts[0]! : '');
        out[request.scope] = { on, values: value ? [value] : [], text: '' };
        break;
      }
      case 'folder':
      case 'file':
        out[request.scope] = { on, values: before ?? [], text: '' };
        break;
      default:
        out[request.scope] = { on, values: [], text: (before ?? []).join(', ') };
    }
  }
  return out;
}

const split = (text: string): string[] => text.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);

function RequestRow({ view, request, choice, onChoice }: { view: PackInspection; request: PermissionRequest; choice: Choice; onChoice(next: Choice): void }): React.JSX.Element {
  const choose = useChooseForGrant();
  const id = useId();
  const set = (change: Partial<Choice>): void => onChoice({ ...choice, ...change });
  return (
    <li className="flex flex-col gap-2 border-t border-line px-4 py-3 first:border-t-0" data-testid="pack-request" data-scope={request.scope} data-kind={request.kind}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        {request.optional ? (
          <label className="inline-flex items-center gap-2 font-medium">
            <input type="checkbox" checked={choice.on} onChange={(e) => set({ on: e.target.checked })} data-testid="pack-request-on" />
            {scopeText(request.scope)}
          </label>
        ) : (
          <span className="font-medium">{scopeText(request.scope)}</span>
        )}
        <code className="text-xs text-fg-subtle">{request.scope}</code>
        <Badge tone={request.optional ? 'neutral' : 'accent'}>{request.optional ? t('packs.request.optional') : t('packs.request.required')}</Badge>
      </div>
      {request.why && <p className="text-sm">{request.why}</p>}
      <p className="text-xs text-fg-subtle">{t('packs.request.neededBy', { workflows: request.neededBy.join(', ') })}</p>
      {choice.on && (
        <div className="flex flex-col gap-1.5">
          {request.kind === 'fixed' && (
            <p className="flex flex-wrap items-center gap-1.5 text-sm">
              {t('packs.request.fixed')}
              {(request.values ?? []).map((v) => (
                <Badge key={v}>
                  <code>{v === '*' ? t('packs.request.any') : v}</code>
                </Badge>
              ))}
            </p>
          )}
          {(request.kind === 'folder' || request.kind === 'file') && (
            <div className="flex flex-col gap-1.5">
              {choice.values.map((v) => (
                <span key={v} className="inline-flex items-center gap-2 text-sm">
                  <FolderOpen aria-hidden="true" className="size-4 text-fg-subtle" />
                  <code className="min-w-0 truncate" data-testid="pack-request-path">
                    {v}
                  </code>
                  <Button size="sm" variant="ghost" aria-label={t('packs.request.forget', { path: v })} onClick={() => set({ values: choice.values.filter((x) => x !== v) })}>
                    <X aria-hidden="true" />
                  </Button>
                </span>
              ))}
              <div>
                <Button size="sm" onClick={() => choose.mutate({ inspection: view.inspection, scope: request.scope }, { onSuccess: (path) => path && set({ values: [...new Set([...choice.values, path])] }) })} disabled={choose.isPending} data-testid="pack-request-choose">
                  {request.kind === 'folder' ? t('packs.request.chooseFolder') : t('packs.request.chooseFile')}
                </Button>
              </div>
            </div>
          )}
          {request.kind === 'account' &&
            (request.accounts.length === 0 ? (
              <p className="text-sm text-warning">
                {t('packs.request.noAccounts')}{' '}
                <Link to="/settings" hash="accounts" className="text-accent-text underline underline-offset-2">
                  {t('packs.request.addAccount')}
                </Link>
              </p>
            ) : (
              <select aria-label={request.ask ?? scopeText(request.scope)} className={cn(selectClass, 'w-64')} value={choice.values[0] ?? ''} onChange={(e) => set({ values: e.target.value ? [e.target.value] : [] })} data-testid="pack-request-account">
                <option value="">{request.ask ?? t('packs.request.chooseAccount')}</option>
                {request.accounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            ))}
          {(request.kind === 'host' || request.kind === 'text') && (
            <>
              <label htmlFor={id} className="text-sm text-fg-muted">
                {request.ask ?? (request.kind === 'host' ? t('packs.request.host') : t('packs.request.text'))}
              </label>
              <Input id={id} className="w-96" value={choice.text} onChange={(e) => set({ text: e.target.value })} placeholder={request.kind === 'host' ? 'https://news.example/feed.xml' : ''} spellCheck={false} autoComplete="off" data-testid="pack-request-text" />
              {request.kind === 'host' && <p className="text-xs text-fg-subtle">{t('packs.request.hostHelp')}</p>}
            </>
          )}
          {choose.error && (
            <p role="alert" className="text-sm text-danger">
              {errorText(choose.error)}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function InspectionView({ initial, onClose, onDone }: { initial: PackInspection; onClose(): void; onDone(message: string): void }): React.JSX.Element {
  const [view, setView] = useState(initial);
  const [choices, setChoices] = useState<Record<string, Choice>>(() => initialChoices(initial));
  const install = useInstallPack();
  const replacing = view.installed && !view.installed.same;
  const action = view.source === 'installed' ? t('packs.grant') : replacing ? t('packs.updateAndGrant') : t('packs.installAndGrant');
  const missing = view.permissions.filter((r) => {
    const c = choices[r.scope];
    if (!c?.on) return !r.optional;
    if (r.kind === 'host' || r.kind === 'text') return split(c.text).length === 0;
    return c.values.length === 0;
  });

  const submit = (): void => {
    const grants = view.permissions
      .filter((r) => choices[r.scope]?.on)
      .map((r) => {
        const c = choices[r.scope]!;
        return { scope: r.scope, values: r.kind === 'host' || r.kind === 'text' ? split(c.text) : c.values };
      })
      .filter((g) => g.values.length > 0);
    install.mutate({ inspection: view.inspection, grants }, { onSuccess: () => onDone(view.source === 'installed' ? t('packs.done.granted', { name: view.name }) : t('packs.done.installed', { name: view.name })) });
  };

  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6" data-testid="pack-inspection" data-pack={view.id} data-source={view.source}>
      <div className="flex flex-wrap items-start gap-3">
        <PackageOpen aria-hidden="true" className="mt-1 size-6 shrink-0 text-fg-muted" />
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold" data-testid="pack-inspection-name">
            {view.name} <span className="font-normal text-fg-muted">{view.version}</span>
          </h2>
          <p className="text-sm text-fg-muted">
            {t('packs.by', { publisher: view.publisher })} · <code>{view.id}</code>
            {view.licence && <> · {view.licence}</>} · {tn('packs.files', view.files, { size: bytes(view.bytes) })}
          </p>
          <p className="mt-1">{view.summary}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose} aria-label={t('action.close')}>
          <X aria-hidden="true" />
        </Button>
      </div>

      <SignatureNotice view={view} onView={(next) => setView(next)} />

      {view.installed && view.source !== 'installed' && (
        <p className="text-sm text-fg-muted" data-testid="pack-installed-note">
          {view.installed.same ? t('packs.alreadyInstalled') : t('packs.replaces', { version: view.installed.version })}
        </p>
      )}
      {view.problems.length > 0 && (
        <ul role="alert" className="flex flex-col gap-1 rounded-md border border-danger bg-danger-subtle px-4 py-3 text-sm" data-testid="pack-problems">
          <li className="font-medium">{t('packs.problems')}</li>
          {view.problems.map((p) => (
            <li key={p} className="flex items-start gap-1.5">
              <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
              {p}
            </li>
          ))}
        </ul>
      )}
      {view.warnings.length > 0 && (
        <ul className="flex flex-col gap-1 text-sm text-fg-muted" data-testid="pack-warnings">
          {view.warnings.map((w) => (
            <li key={w} className="flex items-start gap-1.5">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
              {w}
            </li>
          ))}
        </ul>
      )}

      <Card aria-labelledby="pack-workflows">
        <CardHeader id="pack-workflows" title={t('packs.workflows')} />
        <ul>
          {view.workflows.map((w) => (
            <li key={w.workflow} className="flex flex-col gap-1 border-t border-line px-4 py-3 first:border-t-0" data-testid="pack-workflow" data-workflow={w.workflow}>
              <p className="flex flex-wrap items-center gap-2 font-medium">
                {w.title}
                {w.effect && <EffectBadge effect={w.effect} />}
                {!w.ok && <Badge tone="danger">{t('packs.workflow.broken')}</Badge>}
              </p>
              {w.summary && <p className="text-sm">{w.summary}</p>}
              {w.scopes.length > 0 && <p className="text-xs text-fg-subtle">{t('packs.workflow.uses', { scopes: w.scopes.map(scopeText).join(', ') })}</p>}
              {w.plan && (
                <details>
                  <summary className="cursor-default text-sm text-fg-muted">{t('packs.workflow.plan')}</summary>
                  <pre tabIndex={0} className="mt-2 max-h-64 overflow-auto rounded-md bg-panel p-3 font-mono text-xs whitespace-pre">{w.plan}</pre>
                </details>
              )}
            </li>
          ))}
        </ul>
      </Card>

      <Card aria-labelledby="pack-grant">
        <CardHeader id="pack-grant" title={t('packs.grantTitle')} />
        <p className="px-4 pt-3 text-sm text-fg-muted">{t('packs.grantHelp')}</p>
        {view.permissions.length === 0 ? (
          <p className="px-4 py-3 text-sm text-fg-muted">{t('packs.grantNothing')}</p>
        ) : (
          <ul className="mt-2">
            {view.permissions.map((request) => (
              <RequestRow key={request.scope} view={view} request={request} choice={choices[request.scope]!} onChoice={(next) => setChoices((c) => ({ ...c, [request.scope]: next }))} />
            ))}
          </ul>
        )}
      </Card>

      {view.setup.length > 0 && (
        <Card aria-labelledby="pack-setup">
          <CardHeader id="pack-setup" title={t('packs.setup')} />
          <ul className="flex flex-col gap-1 px-4 py-3 text-sm">
            {view.setup.map((s, i) => (
              <li key={i}>
                <span className="font-medium">{s.name ?? s.kind}</span>
                {s.why && <span className="text-fg-muted"> · {s.why}</span>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {view.automations.length > 0 && (
        <Card aria-labelledby="pack-automations">
          <CardHeader id="pack-automations" title={t('packs.automations')} />
          <ul className="flex flex-col gap-1 px-4 py-3 text-sm">
            {view.automations.map((a) => (
              <li key={`${a.workflow}-${a.title}`}>
                <span className="font-medium">{a.title}</span> <span className="text-fg-muted">· {automationWhen(a)}</span>
              </li>
            ))}
          </ul>
          <p className="px-4 pb-3 text-sm text-fg-muted">{t('packs.automationsLater')}</p>
        </Card>
      )}

      {view.readme && (
        <details className="rounded-lg border border-line" data-testid="pack-readme">
          <summary className="cursor-default px-4 py-2 font-medium">{t('packs.readme')}</summary>
          <pre tabIndex={0} className="max-h-96 overflow-auto border-t border-line px-4 py-3 font-sans text-sm whitespace-pre-wrap">{view.readme}</pre>
        </details>
      )}

      <div className="sticky bottom-0 flex flex-wrap items-center gap-3 border-t border-line bg-canvas py-3">
        <Button variant="primary" onClick={submit} disabled={!view.installable || missing.length > 0 || install.isPending} data-testid="pack-install">
          <ShieldCheck aria-hidden="true" />
          {install.isPending ? t('packs.installing') : action}
        </Button>
        <Button onClick={onClose}>{t('action.cancel')}</Button>
        {!view.installable && <span className="text-sm text-danger">{t('packs.cannotInstall')}</span>}
        {view.installable && missing.length > 0 && <span className="text-sm text-fg-muted">{t('packs.stillNeeded', { scopes: missing.map((r) => scopeText(r.scope)).join(', ') })}</span>}
        {install.error && (
          <p role="alert" className="w-full text-sm text-danger" data-testid="pack-install-error">
            {errorText(install.error)}
          </p>
        )}
      </div>
    </div>
  );
}

function automationWhen(a: SuggestedAutomation): string {
  switch (a.kind) {
    case 'schedule':
      return t('automations.when.schedule', { cron: a.schedule ?? '' });
    case 'folder':
      return t('packs.automation.folder', { pattern: a.pattern ?? '*' });
    case 'webhook':
      return t('automations.kind.webhook');
    case 'mail':
      return t('packs.automation.mail');
  }
}

// ---------------------------------------------------------------- running a pack's workflow

function PackRunDialog({ pack, workflow, initialMode, onClose }: { pack: PackSummary; workflow: string; initialMode: StartMode; onClose(): void }): React.JSX.Element {
  const titleId = useId();
  const navigate = useNavigate();
  const detail = useInstalledPack(pack.id);
  const run = usePackRun();
  const canRun = pack.granted && !pack.changed;
  const [mode, setMode] = useState<StartMode>(canRun ? initialMode : 'dry_run');
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const found = detail.data?.workflows.find((w) => w.workflow === workflow);
  const inputs = useMemo(() => found?.inputs.map(packInput) ?? [], [found]);
  const prompts = found?.inputs.filter((i) => i.prompt) ?? [];
  const title = pack.workflows.find((w) => w.workflow === workflow)?.title ?? workflow;

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    const collected = collectInputs(inputs, values, mode);
    setErrors(collected.problems);
    if (Object.keys(collected.problems).length > 0) return;
    run.mutate(
      { pack: pack.id, workflow, inputs: collected.inputs, mode },
      {
        onSuccess: (started) => {
          onClose();
          void navigate({ to: '/runs/$runId', params: { runId: started.runId } });
        },
      },
    );
  };

  return (
    <Modal open onClose={onClose} labelledBy={titleId} className="flex w-[min(720px,calc(100vw-48px))] flex-col">
      <form onSubmit={submit} noValidate className="flex min-h-0 flex-col" data-testid="pack-run-dialog">
        <header className="flex items-center justify-between border-b border-line px-5 py-3">
          <h2 id={titleId} className="font-semibold">
            {pack.name}: {title}
          </h2>
          <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Segmented<StartMode>
              label={t('runForm.mode')}
              value={mode}
              options={canRun ? [{ value: 'dry_run', label: t('runForm.mode.dry_run') }, { value: 'run', label: t('runForm.mode.run') }] : [{ value: 'dry_run', label: t('runForm.mode.dry_run') }]}
              onChange={setMode}
            />
            {found?.effect && (
              <span className="flex items-center gap-2 text-sm text-fg-muted">
                {t('runForm.effect')}
                <EffectBadge effect={found.effect} />
              </span>
            )}
          </div>
          <p className="mt-2 text-sm text-fg-muted">{t(mode === 'run' ? 'packs.run.help' : 'runForm.mode.dry_run.help')}</p>
          {!canRun && <p className="mt-2 text-sm text-warning">{pack.changed ? t('packs.run.changed') : t('packs.run.notGranted')}</p>}
          {detail.isPending && <p className="mt-4 text-sm text-fg-muted">{t('app.loading')}</p>}
          {detail.error && (
            <p role="alert" className="mt-4 text-sm text-danger">
              {errorText(detail.error)}
            </p>
          )}
          {found && (
            <>
              <InputFields inputs={inputs} mode={mode} values={values} onValues={setValues} errors={errors} notes={Object.fromEntries(prompts.map((p) => [p.name, t('packs.run.prompt')]))} />
              {prompts.map((p) => (
                <details key={p.name} className="mt-3 rounded-md border border-line">
                  <summary className="cursor-default px-3 py-2 text-sm">{t('packs.run.promptOf', { name: p.name })}</summary>
                  <pre tabIndex={0} className="max-h-48 overflow-auto border-t border-line px-3 py-2 font-sans text-sm whitespace-pre-wrap">{p.prompt}</pre>
                </details>
              ))}
            </>
          )}
        </div>
        <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
          {run.error && (
            <p role="alert" className="mr-auto text-sm text-danger" data-testid="pack-run-error">
              {errorText(run.error)}
            </p>
          )}
          <Button onClick={onClose}>{t('action.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={!found || run.isPending} data-testid="pack-run-start">
            {run.isPending ? t('runForm.starting') : t(mode === 'run' ? 'runForm.start.run' : 'runForm.start.dry_run')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------- the list

function PackItem({ pack, onInspect }: { pack: PackSummary; onInspect(view: PackInspection): void }): React.JSX.Element {
  const navigate = useNavigate();
  const inspect = useInspectInstalled();
  const builtIn = useInspectBuiltIn();
  const test = usePackTest();
  const remove = useRemovePack();
  const [running, setRunning] = useState<{ workflow: string; mode: StartMode } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const canRun = pack.granted && !pack.changed;
  const error = errorText(inspect.error) ?? errorText(builtIn.error) ?? errorText(test.error) ?? errorText(remove.error);
  const setUp = (a: SuggestedAutomation): void => {
    if (!a.file) return;
    void navigate({
      to: '/automations',
      search: { workflow: a.file, kind: a.kind, entry: a.workflow, ...(a.schedule ? { schedule: a.schedule } : {}), ...(a.pattern ? { pattern: a.pattern } : {}), ...(a.input ? { input: a.input } : {}), name: `${pack.id}-${a.workflow}`.replace(/_/g, '-').slice(0, 40) },
    });
  };
  return (
    <li className="border-t border-line first:border-t-0" data-testid="pack" data-pack={pack.id} data-granted={pack.granted} data-changed={pack.changed}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
        <Package aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-fg-muted" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {pack.name}
            <span className="font-normal text-fg-muted">{pack.version}</span>
            {pack.builtIn && <Badge tone="neutral">{t('packs.badge.builtin')}</Badge>}
            {pack.signed && !pack.builtIn && (
              <Badge tone="neutral">
                <ShieldCheck aria-hidden="true" />
                {t('packs.badge.signed')}
              </Badge>
            )}
            {!pack.ok && <Badge tone="danger">{t('packs.badge.problems')}</Badge>}
            {pack.changed ? (
              <Badge tone="warning" data-testid="pack-state">
                <TriangleAlert aria-hidden="true" />
                {t('packs.badge.changed')}
              </Badge>
            ) : pack.granted ? (
              <Badge tone="success" data-testid="pack-state">
                <CircleCheck aria-hidden="true" />
                {t('packs.badge.granted')}
              </Badge>
            ) : (
              <Badge tone="warning" data-testid="pack-state">
                <TriangleAlert aria-hidden="true" />
                {t('packs.badge.notGranted')}
              </Badge>
            )}
            {pack.update && <Badge tone="info">{t('packs.badge.update', { version: pack.update })}</Badge>}
          </p>
          <p className="text-sm text-fg-muted">{t('packs.by', { publisher: pack.publisher })}</p>
          <p className="text-sm">{pack.summary}</p>
          {pack.problems.length > 0 && (
            <ul className="mt-1 text-sm text-danger">
              {pack.problems.slice(0, 5).map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {(pack.changed || !pack.granted) && (
            <Button size="sm" variant="primary" onClick={() => inspect.mutate(pack.id, { onSuccess: onInspect })} disabled={inspect.isPending} data-testid="pack-grant-again">
              <ShieldCheck aria-hidden="true" />
              {pack.changed ? t('packs.grantAgain') : t('packs.grant')}
            </Button>
          )}
          {pack.granted && !pack.changed && (
            <Button size="sm" onClick={() => inspect.mutate(pack.id, { onSuccess: onInspect })} disabled={inspect.isPending} data-testid="pack-change-grant">
              {t('packs.changeGrant')}
            </Button>
          )}
          {pack.update && (
            <Button size="sm" onClick={() => builtIn.mutate(pack.id, { onSuccess: onInspect })} disabled={builtIn.isPending} data-testid="pack-update">
              <RefreshCw aria-hidden="true" />
              {t('packs.update')}
            </Button>
          )}
          <Button size="sm" onClick={() => test.mutate(pack.id)} disabled={test.isPending} data-testid="pack-test">
            <FlaskConical aria-hidden="true" />
            {test.isPending ? t('packs.testing') : t('packs.test')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={t('packs.remove', { name: pack.name })} data-testid="pack-remove">
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </div>

      <ul className="flex flex-col px-4 pb-2 pl-13">
        {pack.workflows.map((w) => (
          <li key={w.workflow} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2" data-testid="pack-workflow-row" data-workflow={w.workflow}>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{w.title}</p>
              {w.summary && <p className="text-sm text-fg-muted">{w.summary}</p>}
            </div>
            <Button size="sm" onClick={() => setRunning({ workflow: w.workflow, mode: 'dry_run' })} data-testid="pack-dry-run">
              {t('packs.dryRun')}
            </Button>
            <Button size="sm" variant="primary" onClick={() => setRunning({ workflow: w.workflow, mode: 'run' })} disabled={!canRun} title={canRun ? undefined : t('packs.run.notGranted')} data-testid="pack-run">
              <Play aria-hidden="true" />
              {t('packs.run')}
            </Button>
          </li>
        ))}
      </ul>

      {pack.automations.length > 0 && (
        <div className="px-4 pb-3 pl-13" data-testid="pack-suggested">
          <p className="text-xs font-medium text-fg-subtle">{t('packs.automations')}</p>
          <ul className="flex flex-col gap-1">
            {pack.automations.map((a) => (
              <li key={`${a.workflow}-${a.title}`} className="flex flex-wrap items-center gap-2 text-sm">
                <CalendarClock aria-hidden="true" className="size-4 text-fg-subtle" />
                <span>{a.title}</span>
                <span className="text-fg-muted">· {automationWhen(a)}</span>
                <Button size="sm" variant="ghost" onClick={() => setUp(a)} disabled={!a.file || !canRun} data-testid="pack-set-up">
                  {t('packs.setUp')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {test.data && (
        <div className="px-4 pb-3 pl-13" role="status" data-testid="pack-test-results" data-ok={test.data.ok}>
          <p className={cn('text-sm font-medium', test.data.ok ? 'text-success' : 'text-danger')}>{test.data.ok ? tn('packs.testsPassed', test.data.results.length) : t('packs.testsFailed')}</p>
          <ul className="text-sm">
            {test.data.results.map((r) => (
              <li key={r.name} className="flex items-start gap-1.5">
                {r.ok ? <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />}
                <span>
                  {r.name}
                  {!r.ok && r.message && <span className="text-fg-muted"> · {r.message}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="px-4 pb-2 text-sm text-danger" data-testid="pack-error">
          {error}
        </p>
      )}
      {running && <PackRunDialog pack={pack} workflow={running.workflow} initialMode={running.mode} onClose={() => setRunning(null)} />}
      <Modal open={confirm} onClose={() => setConfirm(false)} label={t('packs.remove', { name: pack.name })} className="w-[min(480px,calc(100vw-48px))]">
        <div className="flex flex-col gap-3 p-5" data-testid="pack-remove-confirm">
          <h2 className="font-semibold">{t('packs.remove', { name: pack.name })}</h2>
          <p className="text-sm">{t('packs.removeHelp')}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(false)}>{t('action.cancel')}</Button>
            <Button variant="danger" onClick={() => remove.mutate(pack.id, { onSettled: () => setConfirm(false) })} disabled={remove.isPending} data-testid="pack-remove-yes">
              {t('packs.removeYes')}
            </Button>
          </div>
        </div>
      </Modal>
    </li>
  );
}

function PacksList({ onInspect, notice, onNotice }: { onInspect(view: PackInspection): void; notice: string | null; onNotice(message: string | null): void }): React.JSX.Element {
  const info = usePacksInfo();
  const builtIn = useInspectBuiltIn();
  const untrust = useUntrustKey();
  const removeGrant = useRemovePack();
  return (
    <QueryView query={info}>
      {(data) => (
        <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6" data-testid="packs-list">
          {notice && (
            <p role="status" className="flex items-center gap-2 rounded-md border border-success bg-success-subtle px-4 py-2 text-sm" data-testid="packs-notice">
              <CircleCheck aria-hidden="true" className="size-4 text-success" />
              <span className="flex-1">{notice}</span>
              <Button size="sm" variant="ghost" aria-label={t('action.close')} onClick={() => onNotice(null)}>
                <X aria-hidden="true" />
              </Button>
            </p>
          )}
          {data.problem && (
            <p role="alert" className="text-sm text-danger" data-testid="packs-problem">
              {data.problem}
            </p>
          )}
          <Card aria-labelledby="packs-installed">
            <CardHeader id="packs-installed" title={t('packs.installed')} />
            {data.packs.length === 0 ? (
              <EmptyState icon={Package} title={t('packs.none')}>
                {t('packs.noneHelp')}
              </EmptyState>
            ) : (
              <ul>
                {data.packs.map((pack) => (
                  <PackItem key={pack.id} pack={pack} onInspect={onInspect} />
                ))}
              </ul>
            )}
          </Card>

          {data.builtIn.length > 0 && (
            <Card aria-labelledby="packs-builtin">
              <CardHeader id="packs-builtin" title={t('packs.builtIn')} />
              <p className="px-4 pt-3 text-sm text-fg-muted">{t('packs.builtInHelp')}</p>
              <ul className="mt-2">
                {data.builtIn.map((b) => (
                  <li key={b.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line px-4 py-3" data-testid="builtin-pack" data-pack={b.id}>
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {b.name} <span className="font-normal text-fg-muted">{b.version}</span>
                      </p>
                      <p className="text-sm">{b.summary}</p>
                    </div>
                    <Button size="sm" onClick={() => builtIn.mutate(b.id, { onSuccess: onInspect })} disabled={builtIn.isPending} data-testid="builtin-pack-open">
                      {t('packs.lookAtIt')}
                    </Button>
                  </li>
                ))}
              </ul>
              {builtIn.error && (
                <p role="alert" className="px-4 pb-3 text-sm text-danger">
                  {errorText(builtIn.error)}
                </p>
              )}
            </Card>
          )}

          {data.orphanGrants.length > 0 && (
            <Card aria-labelledby="packs-orphans">
              <CardHeader id="packs-orphans" title={t('packs.orphans')} />
              <p className="px-4 pt-3 text-sm text-fg-muted">{t('packs.orphansHelp')}</p>
              <ul className="mt-2">
                {data.orphanGrants.map((id) => (
                  <li key={id} className="flex items-center gap-3 border-t border-line px-4 py-2" data-testid="orphan-grant" data-pack={id}>
                    <code className="flex-1">{id}</code>
                    <Button size="sm" onClick={() => removeGrant.mutate(id)} disabled={removeGrant.isPending} data-testid="orphan-grant-remove">
                      {t('packs.orphanRemove')}
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card aria-labelledby="packs-publishers">
            <CardHeader id="packs-publishers" title={t('packs.publishers')} />
            <p className="px-4 pt-3 text-sm text-fg-muted">{t('packs.publishersHelp')}</p>
            {data.trustedKeys.length === 0 ? (
              <p className="px-4 py-3 text-sm text-fg-muted" data-testid="publishers-empty">
                {t('packs.publishersNone')}
              </p>
            ) : (
              <ul className="mt-2">
                {data.trustedKeys.map((k) => (
                  <li key={k.keyId} className="flex flex-wrap items-center gap-3 border-t border-line px-4 py-2" data-testid="publisher" data-key={k.keyId}>
                    <ShieldCheck aria-hidden="true" className="size-4 text-success" />
                    <span className="font-medium">{k.name}</span>
                    <code className="text-xs text-fg-muted">{k.keyId}</code>
                    <span className="flex-1 text-xs text-fg-subtle">{t('packs.publisherAdded', { when: dateTime(k.added) })}</span>
                    <Button size="sm" variant="ghost" onClick={() => untrust.mutate(k.keyId)} disabled={untrust.isPending} aria-label={t('packs.publisherRemove', { name: k.name })} data-testid="publisher-remove">
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {(untrust.error ?? removeGrant.error) && (
              <p role="alert" className="px-4 pb-3 text-sm text-danger">
                {errorText(untrust.error ?? removeGrant.error)}
              </p>
            )}
          </Card>
        </div>
      )}
    </QueryView>
  );
}

// ---------------------------------------------------------------- tables

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

function RowEditor({ table, row, onClose }: { table: string; row: TableRow | null; onClose(): void }): React.JSX.Element {
  const titleId = useId();
  const [key, setKey] = useState(row?.key ?? '');
  const [text, setText] = useState(() => JSON.stringify(row?.row ?? {}, null, 2));
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useSaveRow();
  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      setInvalid(t('tables.invalidJson'));
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setInvalid(t('tables.invalidJson'));
      return;
    }
    setInvalid(null);
    save.mutate({ table, key: key.trim(), row: parsed as Record<string, unknown> }, { onSuccess: onClose });
  };
  return (
    <Modal open onClose={onClose} labelledBy={titleId}>
      <form onSubmit={submit} className="flex flex-col gap-3 p-5" data-testid="row-editor">
        <h2 id={titleId} className="font-semibold">
          {row ? t('tables.editRow', { key: row.key }) : t('tables.addRow')}
        </h2>
        {!row && (
          <label className="flex flex-col gap-1 text-sm">
            {t('tables.key')}
            <Input value={key} onChange={(e) => setKey(e.target.value)} data-testid="row-key" />
          </label>
        )}
        <label className="flex flex-col gap-1 text-sm">
          {t('tables.row')}
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={14} spellCheck={false} className="rounded-md border border-control-line bg-canvas p-2 font-mono text-xs" data-testid="row-json" />
        </label>
        {(invalid ?? errorText(save.error)) && (
          <p role="alert" className="text-sm text-danger">
            {invalid ?? errorText(save.error)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('action.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={save.isPending || !key.trim()} data-testid="row-save">
            {t('action.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function TableDetail({ table }: { table: string }): React.JSX.Element {
  const [offset, setOffset] = useState(0);
  const page = useTablePage(table, offset);
  const remove = useDeleteRow();
  const drop = useDropTable();
  const exportCsv = useExportTable();
  const [editing, setEditing] = useState<TableRow | 'new' | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const rows = page.data?.rows ?? [];
  const columns = useMemo(() => {
    const seen: string[] = [];
    for (const r of rows) for (const k of Object.keys(r.row)) if (!seen.includes(k)) seen.push(k);
    return seen.slice(0, 10);
  }, [rows]);
  const total = page.data?.total ?? 0;
  const copy = (row: TableRow): void => {
    const text = typeof row.row.text === 'string' ? row.row.text : JSON.stringify(row.row, null, 2);
    void window.ael.app.copy(text).then(() => setCopied(row.key));
  };
  const error = errorText(page.error) ?? errorText(remove.error) ?? errorText(drop.error) ?? errorText(exportCsv.error);
  return (
    <section aria-labelledby="table-title" className="flex min-w-0 flex-1 flex-col" data-testid="table-detail" data-table={table}>
      <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <h2 id="table-title" className="flex-1 font-semibold">
          <code>{table}</code> <span className="text-sm font-normal text-fg-muted">{tn('tables.rows', total)}</span>
        </h2>
        <Button size="sm" onClick={() => setEditing('new')} data-testid="table-add-row">
          <Plus aria-hidden="true" />
          {t('tables.addRow')}
        </Button>
        <Button size="sm" onClick={() => exportCsv.mutate(table)} disabled={exportCsv.isPending} data-testid="table-export">
          <Download aria-hidden="true" />
          {t('tables.export')}
        </Button>
        <Button size="sm" variant="danger" onClick={() => setConfirm(true)} disabled={total === 0} data-testid="table-drop">
          {t('tables.drop')}
        </Button>
      </header>
      {exportCsv.data && (
        <p role="status" className="px-4 py-2 text-sm text-fg-muted" data-testid="table-exported">
          {t('tables.exported', { file: exportCsv.data })}
        </p>
      )}
      {error && (
        <p role="alert" className="px-4 py-2 text-sm text-danger">
          {error}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {rows.length === 0 && !page.isPending ? (
          <EmptyState icon={Table2} title={t('tables.emptyTable')} />
        ) : (
          <table className="w-full text-sm" data-testid="table-rows">
            <thead className="sticky top-0 bg-panel text-left">
              <tr>
                <th className="px-3 py-2 font-medium">{t('tables.key')}</th>
                {columns.map((c) => (
                  <th key={c} className="px-3 py-2 font-medium">
                    {c}
                  </th>
                ))}
                <th className="px-3 py-2 font-medium">{t('tables.updated')}</th>
                <th className="px-3 py-2">
                  <span className="sr-only">{t('tables.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-t border-line align-top" data-testid="table-row" data-key={r.key}>
                  <td className="px-3 py-2 font-mono text-xs">{cell(r.key)}</td>
                  {columns.map((c) => (
                    <td key={c} className="max-w-72 px-3 py-2 break-words">
                      {cell(r.row[c])}
                    </td>
                  ))}
                  <td className="px-3 py-2 whitespace-nowrap text-fg-muted">{dateTime(r.updated)}</td>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    <Button size="sm" variant="ghost" onClick={() => copy(r)} aria-label={t('tables.copy', { key: r.key })} title={typeof r.row.text === 'string' ? t('tables.copyText') : t('tables.copyRow')} data-testid="table-row-copy">
                      {copied === r.key ? <CircleCheck aria-hidden="true" /> : <ClipboardCopy aria-hidden="true" />}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(r)} aria-label={t('tables.editRow', { key: r.key })} data-testid="table-row-edit">
                      <Pencil aria-hidden="true" />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => remove.mutate({ table, key: r.key })} disabled={remove.isPending} aria-label={t('tables.deleteRow', { key: r.key })} data-testid="table-row-delete">
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {total > 100 && (
        <footer className="flex items-center justify-end gap-2 border-t border-line px-4 py-2 text-sm">
          <span className="text-fg-muted">{t('tables.range', { from: offset + 1, to: Math.min(offset + 100, total), total })}</span>
          <Button size="sm" onClick={() => setOffset(Math.max(0, offset - 100))} disabled={offset === 0}>
            {t('tables.previous')}
          </Button>
          <Button size="sm" onClick={() => setOffset(offset + 100)} disabled={offset + 100 >= total}>
            {t('tables.next')}
          </Button>
        </footer>
      )}
      {editing && <RowEditor table={table} row={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <Modal open={confirm} onClose={() => setConfirm(false)} label={t('tables.drop')} className="w-[min(480px,calc(100vw-48px))]">
        <div className="flex flex-col gap-3 p-5" data-testid="table-drop-confirm">
          <h2 className="font-semibold">{t('tables.dropTitle', { table })}</h2>
          <p className="text-sm">{t('tables.dropHelp')}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(false)}>{t('action.cancel')}</Button>
            <Button variant="danger" onClick={() => drop.mutate(table, { onSettled: () => setConfirm(false) })} disabled={drop.isPending} data-testid="table-drop-yes">
              {t('tables.dropYes')}
            </Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}

function TablesView({ table, onTable }: { table: string | undefined; onTable(table: string): void }): React.JSX.Element {
  const tables = useTables();
  return (
    <QueryView query={tables}>
      {(list) =>
        list.length === 0 ? (
          <EmptyState icon={Table2} title={t('tables.none')}>
            {t('tables.noneHelp')}
          </EmptyState>
        ) : (
          <div className="flex h-full min-h-0" data-testid="tables-view">
            <nav aria-label={t('tables.list')} className="w-56 shrink-0 overflow-auto border-r border-line p-2">
              <ul className="flex flex-col gap-0.5">
                {list.map((x) => (
                  <li key={x.table}>
                    <button
                      type="button"
                      onClick={() => onTable(x.table)}
                      aria-current={(table ?? list[0]!.table) === x.table ? 'true' : undefined}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm text-fg-muted hover:bg-hover aria-[current=true]:bg-active aria-[current=true]:text-fg"
                      data-testid="table-choice"
                      data-table={x.table}
                    >
                      <code className="truncate">{x.table}</code>
                      <span className="text-xs text-fg-subtle">{x.rows}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
            <TableDetail key={table ?? list[0]!.table} table={list.some((x) => x.table === table) ? table! : list[0]!.table} />
          </div>
        )
      }
    </QueryView>
  );
}

// ---------------------------------------------------------------- the screen

export function PacksScreen(): React.JSX.Element {
  const { tab, table } = route.useSearch();
  const navigate = route.useNavigate();
  const ready = useEngineReady();
  const importPack = useImportPack();
  const [inspection, setInspection] = useState<PackInspection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const open = (view: PackInspection): void => {
    setNotice(null);
    setInspection(view);
  };
  return (
    <Page
      title={t('packs.title')}
      description={t('packs.description')}
      scroll={false}
      actions={
        !inspection && (
          <Button variant="primary" onClick={() => importPack.mutate(undefined, { onSuccess: (view) => view && open(view) })} disabled={!ready || importPack.isPending} data-testid="packs-import">
            <PackageOpen aria-hidden="true" />
            {t('packs.import')}
          </Button>
        )
      }
    >
      {inspection ? (
        <div className="h-full overflow-auto">
          <InspectionView
            key={inspection.inspection}
            initial={inspection}
            onClose={() => setInspection(null)}
            onDone={(message) => {
              setInspection(null);
              setNotice(message);
            }}
          />
        </div>
      ) : (
        <Tabs value={tab ?? 'packs'} onValueChange={(value) => void navigate({ search: { tab: value === 'tables' ? 'tables' : undefined }, replace: true })} className="flex h-full min-h-0 flex-col" data-testid="packs-screen">
          <TabsList>
            <TabsTrigger value="packs" data-testid="packs-tab">
              <Package aria-hidden="true" />
              {t('packs.tab.packs')}
            </TabsTrigger>
            <TabsTrigger value="tables" data-testid="tables-tab">
              <Table2 aria-hidden="true" />
              {t('packs.tab.tables')}
            </TabsTrigger>
          </TabsList>
          {importPack.error && (
            <p role="alert" className="px-6 pt-3 text-sm text-danger" data-testid="packs-import-error">
              {errorText(importPack.error)}
            </p>
          )}
          <TabsContent value="packs" className="overflow-auto">
            <PacksList onInspect={open} notice={notice} onNotice={setNotice} />
          </TabsContent>
          <TabsContent value="tables" className="flex min-h-0 flex-col">
            <TablesView table={table} onTable={(name) => void navigate({ search: { tab: 'tables', table: name }, replace: true })} />
          </TabsContent>
        </Tabs>
      )}
    </Page>
  );
}
