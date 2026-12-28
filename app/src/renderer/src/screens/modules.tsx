// The Modules screen (plan section 7.1; docs/modules.md; docs/decisions/0016): the optional speech,
// voice, image, video and OCR modules, as they fit this computer: runs well, runs slowly, or does not run
// here (with the reason), with their download sizes and licences. Installing, changing a module's models
// and removing it each take a click; a module gives no permissions of its own.
import { AudioLines, CircleCheck, CircleSlash, Cpu, Download, ExternalLink, Gauge, Puzzle, RefreshCw, Square, Trash2, TriangleAlert, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { FitState, ModuleInfo, ModuleJob, ModulesInfo } from '../../../shared/modules';
import { Page } from '../components/page';
import { errorText } from '../components/settings-parts';
import { EmptyState, OfflineState, QueryView } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Modal } from '../components/ui/modal';
import { Tooltip } from '../components/ui/tooltip';
import { t, type MessageKey } from '../i18n';
import { cn } from '../lib/cn';
import { bytes, sentences } from '../lib/format';
import {
  downloadFor,
  initialChoice,
  useCancelModule,
  useInstallModule,
  useModulesInfo,
  useOpenLicence,
  useRefreshModules,
  useRemoveModule,
  useStopModule,
} from '../lib/modules';

export function ModulesScreen(): React.JSX.Element {
  const info = useModulesInfo();
  const refresh = useRefreshModules();
  return (
    <Page
      title={t('modules.title')}
      description={t('modules.description')}
      actions={
        <Button onClick={() => refresh.mutate()} disabled={refresh.isPending} data-testid="modules-recheck">
          <RefreshCw aria-hidden="true" className={cn(refresh.isPending && 'animate-spin')} />
          {t('modules.recheck')}
        </Button>
      }
    >
      <QueryView query={info}>{(data) => <ModulesList info={data} />}</QueryView>
    </Page>
  );
}

function ModulesList({ info }: { info: ModulesInfo }): React.JSX.Element {
  if (!info.available) return <OfflineState />;
  const job = info.jobs[0] ?? null;
  return (
    <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6">
      <Machine info={info} />
      {info.errors.length > 0 && (
        <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger">
          {t('modules.catalogErrors', { errors: info.errors.join('; ') })}
        </p>
      )}
      {info.modules.length === 0 ? (
        <EmptyState icon={Puzzle} title={t('modules.none')}>
          {t('modules.noneHelp')}
        </EmptyState>
      ) : (
        <ul className="flex flex-col gap-4" aria-label={t('modules.title')}>
          {info.modules.map((m) => (
            // Keyed by what is installed too: after an install or a removal the form starts again from it.
            <ModuleCard key={`${m.id}:${m.installed ? m.installed.models.join(',') : '-'}`} module={m} job={job?.id === m.id ? job : null} otherJob={job !== null && job.id !== m.id} failure={info.failures[m.id] ?? null} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Machine({ info }: { info: ModulesInfo }): React.JSX.Element | null {
  const m = info.machine;
  if (!m) return null;
  const gb = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)} GB`;
  const what =
    m.accelerator === 'nvidia' || m.accelerator === 'amd'
      ? t('modules.machine.gpu', { gpu: m.gpu, vram: gb(m.vramGb), ram: gb(m.ramGb) })
      : m.accelerator === 'apple'
        ? t('modules.machine.apple', { chip: m.gpu || 'Apple silicon', memory: gb(m.memoryGb) })
        : t('modules.machine.cpu', { ram: gb(m.ramGb) });
  return (
    <p className="flex items-center gap-2 text-sm text-fg-muted" data-testid="modules-machine">
      <Cpu aria-hidden="true" className="size-4 shrink-0" />
      <span>
        {what}
        {m.freeDiskBytes !== null && ` ${t('modules.machine.disk', { free: bytes(m.freeDiskBytes) })}`}
      </span>
    </p>
  );
}

const FIT: Record<FitState, { tone: 'success' | 'warning' | 'neutral'; icon: typeof CircleCheck; label: MessageKey }> = {
  compatible: { tone: 'success', icon: CircleCheck, label: 'modules.fit.compatible' },
  slow: { tone: 'warning', icon: Gauge, label: 'modules.fit.slow' },
  unsupported: { tone: 'neutral', icon: CircleSlash, label: 'modules.fit.unsupported' },
};

function FitBadge({ state, testId }: { state: FitState; testId?: string }): React.JSX.Element {
  const fit = FIT[state];
  const Icon = fit.icon;
  return (
    <Badge tone={fit.tone} data-testid={testId} data-state={state}>
      <Icon aria-hidden="true" />
      {t(fit.label)}
    </Badge>
  );
}

const ACCELERATORS: Record<string, MessageKey> = {
  nvidia: 'modules.accelerator.nvidia',
  amd: 'modules.accelerator.amd',
  apple: 'modules.accelerator.apple',
  cpu: 'modules.accelerator.cpu',
};

function acceleratorLabel(accelerator: string): string {
  const key = ACCELERATORS[accelerator];
  return key ? t(key) : accelerator;
}

/** A reason from a manifest ("needs macOS 14 or later") as a sentence. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

const LANGUAGES: Record<string, string> = { typescript: 'TypeScript', tsx: 'TSX', javascript: 'JavaScript', python: 'Python' };

function languageLabel(id: string): string {
  return LANGUAGES[id] ?? id;
}

function ModuleCard({ module, job, otherJob, failure }: { module: ModuleInfo; job: ModuleJob | null; otherJob: boolean; failure: string | null }): React.JSX.Element {
  const titleId = useId();
  const install = useInstallModule();
  const remove = useRemoveModule();
  const cancel = useCancelModule();
  const stop = useStopModule();
  const openLicence = useOpenLicence();
  const installedModels = module.installed?.models ?? null;
  const [chosen, setChosen] = useState<string[]>(() => initialChoice(module));
  const [accepted, setAccepted] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);

  const unsupported = module.fit.state === 'unsupported';
  const working = job !== null;
  const needsLicence = module.models.filter((m) => chosen.includes(m.id) && m.acceptLicence && !m.installed && !accepted.includes(m.id));
  const changed = installedModels === null || !sameSet(chosen, installedModels) || module.update;
  const noModel = module.models.length > 0 && chosen.length === 0;
  const download = useMemo(() => downloadFor(module, chosen), [module, chosen]);
  const error = errorText(install.error) ?? errorText(remove.error) ?? errorText(stop.error) ?? errorText(openLicence.error);
  const action = installedModels === null ? t('modules.install') : module.update ? t('modules.update') : t('modules.apply');

  return (
    <li>
      <Card aria-labelledby={titleId} data-testid={`module-${module.id}`}>
        <CardHeader
          id={titleId}
          title={
            <span className="flex flex-wrap items-center gap-2">
              {module.name}
              <FitBadge state={module.fit.state} testId={`module-${module.id}-fit`} />
              {module.installed && (
                <Badge tone="accent" data-testid={`module-${module.id}-installed`}>
                  {t('modules.installed', { version: module.installed.version })}
                </Badge>
              )}
              {module.update && <Badge tone="info">{t('modules.updateAvailable', { version: module.version })}</Badge>}
              {module.running && <Badge tone="info">{t('modules.running')}</Badge>}
              {module.busy && <Badge tone="warning">{t('modules.busy')}</Badge>}
            </span>
          }
          actions={
            module.running ? (
              <Tooltip content={t('modules.stopHelp')}>
                <Button size="sm" onClick={() => stop.mutate(module.id)} disabled={stop.isPending || module.busy}>
                  <Square aria-hidden="true" />
                  {t('modules.stop')}
                </Button>
              </Tooltip>
            ) : undefined
          }
        />
        <div className="flex flex-col gap-3 px-4 py-3">
          <p className="text-sm">{module.summary}</p>
          {module.fit.reasons.length > 0 && (
            <p className={cn('flex items-start gap-2 text-sm', unsupported ? 'text-fg-muted' : 'text-warning')} data-testid={`module-${module.id}-reasons`}>
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <span>{sentences(module.fit.reasons)}</span>
            </p>
          )}
          <div className="flex flex-wrap gap-1.5" aria-label={t('modules.capabilities')}>
            {module.capabilities.map((c) => (
              <Badge key={c} className="font-mono">
                {c}
              </Badge>
            ))}
            {module.accelerator && <Badge tone="neutral">{acceleratorLabel(module.accelerator)}</Badge>}
          </div>

          {module.models.length > 0 && (
            <fieldset className="flex flex-col gap-1" disabled={working || unsupported}>
              <legend className="mb-1 text-sm font-medium">{t('modules.models')}</legend>
              {module.models.map((m) => {
                const off = m.fit.state === 'unsupported';
                const on = chosen.includes(m.id);
                return (
                  <div key={m.id} className="flex flex-col gap-1 rounded-md border border-line px-3 py-2" data-testid={`model-${module.id}-${m.id}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <label className={cn('flex min-w-0 items-center gap-2', off && 'text-fg-muted')}>
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={off && !on}
                          onChange={(e) => setChosen((c) => (e.target.checked ? [...c, m.id] : c.filter((x) => x !== m.id)))}
                          data-testid={`model-${module.id}-${m.id}-check`}
                        />
                        <span className="font-medium">{m.name}</span>
                      </label>
                      <span className="text-sm text-fg-muted">{bytes(m.downloadBytes)}</span>
                      {m.fit.state !== 'compatible' && <FitBadge state={m.fit.state} />}
                      {!m.verified && (
                        <Tooltip content={t('modules.unverifiedHelp')}>
                          <Badge tone="warning" data-testid={`model-${module.id}-${m.id}-unverified`}>
                            {t('modules.unverified')}
                          </Badge>
                        </Tooltip>
                      )}
                      {m.installed && <Badge tone="accent">{t('modules.modelInstalled')}</Badge>}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto"
                        onClick={() => openLicence.mutate({ id: module.id, model: m.id })}
                        aria-label={t('modules.licenceOf', { name: m.name, licence: m.licence.name })}
                      >
                        {m.licence.name}
                        <ExternalLink aria-hidden="true" />
                      </Button>
                    </div>
                    <p className="text-sm text-fg-muted">{m.summary}</p>
                    {m.fit.reasons.length > 0 && <p className="text-sm text-fg-muted">{sentences(m.fit.reasons)}</p>}
                    {on && m.acceptLicence && !m.installed && (
                      <label className="flex items-center gap-2 text-sm" data-testid={`model-${module.id}-${m.id}-accept`}>
                        <input type="checkbox" checked={accepted.includes(m.id)} onChange={(e) => setAccepted((a) => (e.target.checked ? [...a, m.id] : a.filter((x) => x !== m.id)))} />
                        {t('modules.accept', { licence: m.licence.name })}
                      </label>
                    )}
                  </div>
                );
              })}
            </fieldset>
          )}

          {module.languages.length > 0 && (
            <p className="text-sm text-fg-muted" data-testid={`module-${module.id}-languages`}>
              {t('modules.languages', { languages: module.languages.map(languageLabel).join(', ') })}
            </p>
          )}
          {module.runtimeBytes > 0 && !module.installed && (
            <p className="text-sm text-fg-muted" data-testid={`module-${module.id}-runtime`}>
              {t('modules.needsNode', { size: bytes(module.runtimeBytes) })}
            </p>
          )}
          {module.components.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-1 text-sm text-fg-muted">
              {t('modules.includes')}
              {module.components.map((c) => (
                <Button key={c.name} variant="ghost" size="sm" onClick={() => openLicence.mutate({ id: module.id, component: c.name })} aria-label={t('modules.licenceOf', { name: c.name, licence: c.licence })}>
                  {c.name} ({c.licence})
                  <ExternalLink aria-hidden="true" />
                </Button>
              ))}
            </p>
          )}

          {job && <JobProgress job={job} onCancel={() => cancel.mutate(module.id)} />}
          {failure && !job && (
            <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-sm text-danger" data-testid={`module-${module.id}-failure`}>
              {t('modules.failed', { error: failure })}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          {!unsupported && !working && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-3">
              {changed && !noModel && download > 0 && <span className="mr-auto text-sm text-fg-muted">{t('modules.download', { size: bytes(download) })}</span>}
              {noModel && <span className="mr-auto text-sm text-fg-muted">{installedModels ? t('modules.noModelInstalled') : t('modules.noModel')}</span>}
              {module.installed && (
                <Button variant="danger" onClick={() => setConfirm(true)} disabled={otherJob || module.busy} data-testid={`module-${module.id}-remove`}>
                  <Trash2 aria-hidden="true" />
                  {t('modules.remove')}
                </Button>
              )}
              {changed && (
                <Tooltip content={needsLicence.length > 0 ? t('modules.acceptFirst') : otherJob ? t('modules.otherJob') : action}>
                  <span>
                    <Button
                      variant="primary"
                      onClick={() => install.mutate({ id: module.id, models: chosen, acceptLicences: accepted })}
                      disabled={install.isPending || otherJob || noModel || needsLicence.length > 0 || module.busy}
                      data-testid={`module-${module.id}-install`}
                    >
                      <Download aria-hidden="true" />
                      {action}
                    </Button>
                  </span>
                </Tooltip>
              )}
            </div>
          )}
        </div>
      </Card>
      <Modal open={confirm} onClose={() => setConfirm(false)} label={t('modules.removeTitle', { name: module.name })} className="w-[min(480px,calc(100vw-48px))]">
        <div className="flex flex-col gap-3 p-5" data-testid="module-remove-confirm">
          <h2 className="font-semibold">{t('modules.removeTitle', { name: module.name })}</h2>
          <p className="text-sm">{t('modules.removeHelp')}</p>
          <div className="flex justify-end gap-2">
            <Button onClick={() => setConfirm(false)}>{t('action.cancel')}</Button>
            <Button variant="danger" onClick={() => remove.mutate(module.id, { onSettled: () => setConfirm(false) })} disabled={remove.isPending} data-testid="module-remove-yes">
              {t('modules.removeYes')}
            </Button>
          </div>
        </div>
      </Modal>
    </li>
  );
}

function JobProgress({ job, onCancel }: { job: ModuleJob; onCancel: () => void }): React.JSX.Element {
  const percent = job.fraction === null ? null : Math.round(job.fraction * 100);
  return (
    <div className="flex flex-col gap-1.5" data-testid={`module-${job.id}-progress`}>
      <div className="flex items-center gap-2 text-sm">
        <AudioLines aria-hidden="true" className="size-4 shrink-0 animate-pulse text-accent-text" />
        <span className="min-w-0 flex-1 truncate">{job.message}</span>
        {job.totalBytes > 0 && (
          <span className="text-fg-muted tabular-nums">
            {bytes(job.doneBytes)} / {bytes(job.totalBytes)}
          </span>
        )}
        {job.kind === 'install' && (
          <Button size="sm" variant="ghost" onClick={onCancel} data-testid={`module-${job.id}-cancel`}>
            <X aria-hidden="true" />
            {t('modules.cancel')}
          </Button>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={job.message}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== null ? { 'aria-valuenow': percent } : {})}
        className="h-1.5 overflow-hidden rounded-full bg-hover"
      >
        <div className={cn('h-full rounded-full bg-accent transition-[width]', percent === null && 'w-1/3 animate-pulse')} style={percent !== null ? { width: `${percent}%` } : undefined} />
      </div>
    </div>
  );
}
