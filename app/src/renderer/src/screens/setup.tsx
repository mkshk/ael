// The setup wizard (plan, M3; docs/desktop-app.md, "Setup"): check the computer, choose a plan,
// install with progress, then apply the model settings to the policy with a click.
import { Link, useNavigate } from '@tanstack/react-router';
import {
  CircleCheck,
  CircleDashed,
  CircleX,
  Cpu,
  FolderOpen,
  HardDrive,
  LoaderCircle,
  MemoryStick,
  Monitor,
  Pause,
  Play,
  SkipForward,
  Sparkles,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { InstallRequest, Machine, OllamaMode, Plan, PlanChoice, Progress, Proposal, Role, Step, StepState } from '../../../shared/setup';
import { Page } from '../components/page';
import { ErrorState, LoadingRows } from '../components/states';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { t, tDynamic, type MessageKey } from '../i18n';
import { ApiError } from '../lib/api';
import { cn } from '../lib/cn';
import { useEngineReady } from '../lib/engine';
import { bytes, memory, rate } from '../lib/format';
import {
  isActive,
  useApplyPolicy,
  useChooseModelsDir,
  useControl,
  useForgetScan,
  useInstall,
  usePlan,
  useProgressStore,
  useProposal,
  useSetupView,
  useSkipSetup,
} from '../lib/setup';

type Stage = 'welcome' | 'plan' | 'install' | 'apply' | 'done';
const STAGES: Stage[] = ['welcome', 'plan', 'install', 'apply', 'done'];
const ROLES: Role[] = ['default', 'vision', 'coder', 'embed'];

function Stepper({ stage }: { stage: Stage }): React.JSX.Element {
  const at = STAGES.indexOf(stage);
  return (
    <ol aria-label={t('setup.steps')} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      {STAGES.map((s, i) => (
        <li key={s} aria-current={s === stage ? 'step' : undefined} className="flex items-center gap-2">
          <span
            className={cn(
              'inline-flex size-5 items-center justify-center rounded-full border text-xs font-medium',
              i < at && 'border-transparent bg-success-subtle text-success',
              i === at && 'border-transparent bg-accent text-accent-fg',
              i > at && 'border-line-strong text-fg-subtle',
            )}
          >
            {i < at ? <CircleCheck aria-hidden="true" className="size-3.5" /> : i + 1}
          </span>
          <span className={cn(i === at ? 'font-medium text-fg' : 'text-fg-muted')}>{t(`setup.step.${s}`)}</span>
          {i < STAGES.length - 1 && <span aria-hidden="true" className="mx-1 h-px w-6 bg-line-strong" />}
        </li>
      ))}
    </ol>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.code === 'presence_required') return t('setup.error.presence');
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------- welcome

function Welcome({ onStart }: { onStart(): void }): React.JSX.Element {
  const skip = useSkipSetup();
  const navigate = useNavigate();
  return (
    <Card aria-labelledby="setup-welcome" className="mx-auto max-w-2xl">
      <div className="flex flex-col gap-4 px-6 py-6">
        <Sparkles aria-hidden="true" className="size-8 text-accent" strokeWidth={1.5} />
        <h2 id="setup-welcome" className="text-lg font-semibold">
          {t('setup.welcome.heading')}
        </h2>
        <p>{t('setup.welcome.body')}</p>
        <p className="text-fg-muted">{t('setup.welcome.local')}</p>
        <p className="text-fg-muted">{t('setup.welcome.network')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="primary" onClick={onStart} data-autofocus>
            {t('setup.welcome.start')}
          </Button>
          <Button
            variant="ghost"
            disabled={skip.isPending}
            onClick={() => skip.mutate(undefined, { onSuccess: () => void navigate({ to: '/' }) })}
          >
            {t('setup.welcome.later')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------- the computer

function MachineRow({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-start gap-3 border-b border-line px-4 py-2.5 last:border-0">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-subtle" />
      <span className="w-28 shrink-0 font-medium">{label}</span>
      <div className="min-w-0 flex-1 text-fg-muted">{children}</div>
    </div>
  );
}

function MachineCard({ machine }: { machine: Machine }): React.JSX.Element {
  const usable = machine.gpus.filter((g) => g.usable);
  return (
    <Card aria-labelledby="setup-machine" data-testid="setup-machine" data-tier={machine.tier.id}>
      <CardHeader
        id="setup-machine"
        title={t('setup.machine')}
        actions={<Badge tone="accent">{t('setup.machine.tier', { tier: machine.tier.id })}</Badge>}
      />
      <p className="border-b border-line px-4 py-2.5" data-testid="setup-tier-describe">
        {machine.tier.describe}
      </p>
      <MachineRow icon={Monitor} label={t('setup.machine.os')}>
        {machine.os.version && !machine.os.name.includes(machine.os.version) ? `${machine.os.name} ${machine.os.version}` : machine.os.name} ({machine.os.arch})
      </MachineRow>
      <MachineRow icon={Cpu} label={t('setup.machine.cpu')}>
        {machine.cpu.model ?? '–'}
        {machine.cpu.cores !== null && (
          <span className="block text-sm">{t('setup.machine.cores', { cores: machine.cpu.cores, threads: machine.cpu.threads ?? machine.cpu.cores })}</span>
        )}
      </MachineRow>
      <MachineRow icon={MemoryStick} label={t('setup.machine.memory')}>
        {t('setup.machine.memoryValue', { total: memory(machine.memory.totalBytes), available: memory(machine.memory.availableBytes) })}
      </MachineRow>
      <MachineRow icon={Sparkles} label={t('setup.machine.gpu')}>
        {machine.gpus.length === 0
          ? t('setup.machine.noGpu')
          : machine.gpus.map((g, i) => (
              <span key={`${g.name}-${i}`} className="block">
                {g.name ?? g.vendor}
                {g.vramBytes !== null && `, ${memory(g.vramBytes)}`}
                {g.unifiedMemoryBytes !== null && `, ${memory(g.unifiedMemoryBytes)}`}
                {!g.usable && g.note && <span className="block text-sm">{g.note}</span>}
              </span>
            ))}
        {machine.gpus.length > 0 && usable.length === 0 && <span className="block text-sm">{t('setup.machine.noGpu')}</span>}
      </MachineRow>
      <MachineRow icon={HardDrive} label={t('setup.machine.disk')}>
        {bytes(machine.disk.freeBytes)}
      </MachineRow>
      {machine.warnings.length > 0 && (
        <ul className="flex flex-col gap-1 border-t border-line px-4 py-2.5 text-sm text-warning">
          {machine.warnings.map((w) => (
            <li key={w} className="flex gap-2">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {w}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------- the plan

function ChoiceCard({
  value,
  current,
  onChange,
  title,
  help,
  summary,
}: {
  value: PlanChoice;
  current: PlanChoice;
  onChange(value: PlanChoice): void;
  title: string;
  help: string;
  summary?: string;
}): React.JSX.Element {
  const checked = value === current;
  return (
    <label
      className={cn(
        'flex cursor-default flex-col gap-1 rounded-lg border px-4 py-3 has-focus-visible:outline-2 has-focus-visible:outline-focus',
        checked ? 'border-accent bg-accent-subtle' : 'border-line hover:bg-hover',
      )}
    >
      <span className="flex items-center gap-2 font-medium">
        <input type="radio" name="setup-plan" value={value} checked={checked} onChange={() => onChange(value)} className="accent-accent" />
        {title}
      </span>
      <span className="text-sm text-fg-muted">{help}</span>
      {summary && <span className="text-sm font-medium">{summary}</span>}
    </label>
  );
}

const selectClass =
  'h-control w-full rounded-md border border-control-line bg-canvas px-2 text-fg focus-visible:border-focus focus-visible:outline-1 focus-visible:outline-offset-0';

function CustomRoles({
  proposal,
  roles,
  setRoles,
  postgres,
  setPostgres,
}: {
  proposal: Proposal;
  roles: Partial<Record<Role, string | null>>;
  setRoles(roles: Partial<Record<Role, string | null>>): void;
  postgres: boolean;
  setPostgres(value: boolean): void;
}): React.JSX.Element {
  const usable = (role: Role) => proposal.models.filter((m) => m.uses.includes(role === 'default' ? 'chat' : role));
  return (
    <div className="grid gap-3 border-t border-line px-4 py-3 sm:grid-cols-2" data-testid="setup-custom">
      {ROLES.map((role) => {
        const id = `setup-role-${role}`;
        const optional = role === 'vision' || role === 'coder';
        return (
          <div key={role} className="flex flex-col gap-1">
            <label htmlFor={id} className="text-sm font-medium">
              {t(`setup.plan.role.${role}`)}
            </label>
            <select
              id={id}
              className={selectClass}
              value={roles[role] ?? ''}
              onChange={(event) => setRoles({ ...roles, [role]: event.target.value || null })}
            >
              {optional && <option value="">{t('setup.plan.role.none')}</option>}
              {usable(role).map((m) => (
                <option key={m.name} value={m.name}>
                  {m.family} ({bytes(m.sizeBytes)})
                </option>
              ))}
            </select>
          </div>
        );
      })}
      {proposal.target && (
        <label className="flex items-start gap-2 sm:col-span-2">
          <input type="checkbox" checked={postgres} onChange={(event) => setPostgres(event.target.checked)} className="mt-1 accent-accent" />
          <span>
            <span className="font-medium">{t('setup.plan.postgres')}</span>
            <span className="block text-sm text-fg-muted">{t('setup.plan.postgres.help')}</span>
          </span>
        </label>
      )}
    </div>
  );
}

function PlanItems({ plan }: { plan: Plan }): React.JSX.Element {
  return (
    <table className="w-full border-collapse text-left" data-testid="setup-items">
      <caption className="sr-only">{t('setup.plan.items')}</caption>
      <tbody>
        {plan.items.map((item) => (
          <tr key={item.id} className="border-b border-line align-top last:border-0" data-item={item.id} data-present={item.present}>
            <td className="py-2 pr-3 pl-4">
              <span className="font-medium">{item.label}</span>
              <span className="block text-sm text-fg-muted">{item.detail}</span>
              <span className="block text-xs text-fg-subtle">{t('setup.plan.licence', { licence: item.licence })}</span>
            </td>
            <td className="py-2 pr-4 pl-3 text-right text-sm whitespace-nowrap">
              {item.present ? (
                <span className="inline-flex items-center gap-1 text-success">
                  <CircleCheck aria-hidden="true" className="size-4" />
                  {t('setup.plan.present')}
                </span>
              ) : (
                <>
                  <span className="block">{bytes(item.downloadBytes)}</span>
                  <span className="block text-fg-subtle">{t('setup.plan.disk')}: {bytes(item.diskBytes)}</span>
                </>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PlanStage({ onBack, onInstalling }: { onBack(): void; onInstalling(): void }): React.JSX.Element {
  const ready = useEngineReady();
  const proposal = useProposal();
  const [choice, setChoice] = useState<PlanChoice>('recommended');
  const [mode, setMode] = useState<OllamaMode>('managed');
  const [roles, setRoles] = useState<Partial<Record<Role, string | null>>>({});
  const [postgres, setPostgres] = useState(true);
  const chooseDir = useChooseModelsDir();
  const install = useInstall();

  // Custom starts from the recommended roles; an unsupported computer can only use its own Ollama.
  useEffect(() => {
    if (!proposal.data) return;
    if (Object.keys(roles).length === 0) {
      setRoles(Object.fromEntries(proposal.data.recommended.roles.map((r) => [r.role, r.model])));
      setPostgres(proposal.data.recommended.postgres);
    }
    if (!proposal.data.target && proposal.data.existingOllama) setMode('existing');
  }, [proposal.data, roles]);

  const request = useMemo<InstallRequest | null>(() => {
    if (!proposal.data) return null;
    if (choice !== 'custom') return { choice, ollama: mode };
    return { choice, ollama: mode, roles, postgres };
  }, [proposal.data, choice, mode, roles, postgres]);
  const plan = usePlan(request);
  // The cards' sizes follow the model server chosen below (AEL's own Ollama adds its download).
  const recommendedPlan = usePlan(proposal.data ? { choice: 'recommended', ollama: mode } : null);
  const minimalPlan = usePlan(proposal.data ? { choice: 'minimal', ollama: mode } : null);

  if (!ready && !proposal.data) return <LoadingRows label={t('setup.scan.needsEngine')} />;
  if (proposal.error) return <ErrorState error={proposal.error} onRetry={() => void proposal.refetch()} />;
  if (!proposal.data) {
    return (
      <div role="status" className="flex items-center justify-center gap-2 py-16 text-fg-muted">
        <LoaderCircle aria-hidden="true" className="size-5 animate-spin" />
        {t('setup.scan.running')}
      </div>
    );
  }
  const data = proposal.data;
  const current = plan.data ?? (choice === 'minimal' ? data.minimal : data.recommended);
  const summary = (p: Plan): string => t('setup.plan.total', { download: bytes(p.downloadBytes), disk: bytes(p.diskBytes) });
  const cardSize = (p: Plan | undefined): string | undefined =>
    p === undefined ? undefined : p.downloadBytes === 0 ? t('setup.plan.card.installed') : t('setup.plan.card.download', { size: bytes(p.downloadBytes) });
  const cardPlan = (fetched: Plan | undefined, managed: Plan): Plan | undefined => fetched ?? (mode === 'managed' ? managed : undefined);
  const lowDisk = data.freeBytes !== null && current.diskBytes > data.freeBytes;
  const cannotInstall = !data.target && mode === 'managed';
  const modelNames = data.existingOllama?.models.length ? data.existingOllama.models.join(', ') : t('setup.plan.ollama.noModels');

  return (
    <div className="flex flex-col gap-4">
      <MachineCard machine={data.machine} />
      <Card aria-labelledby="setup-plan">
        <CardHeader id="setup-plan" title={t('setup.plan.heading')} />
        <fieldset className="grid gap-3 px-4 py-3 md:grid-cols-3">
          <legend className="sr-only">{t('setup.plan.choice')}</legend>
          <ChoiceCard value="recommended" current={choice} onChange={setChoice} title={t('setup.plan.recommended')} help={t('setup.plan.recommended.help')} summary={cardSize(cardPlan(recommendedPlan.data, data.recommended))} />
          <ChoiceCard value="minimal" current={choice} onChange={setChoice} title={t('setup.plan.minimal')} help={t('setup.plan.minimal.help')} summary={cardSize(cardPlan(minimalPlan.data, data.minimal))} />
          <ChoiceCard value="custom" current={choice} onChange={setChoice} title={t('setup.plan.custom')} help={t('setup.plan.custom.help')} />
        </fieldset>
        {choice === 'custom' && <CustomRoles proposal={data} roles={roles} setRoles={setRoles} postgres={postgres} setPostgres={setPostgres} />}
        {(data.existingOllama || !data.target) && (
          <div role="radiogroup" aria-labelledby="setup-ollama-label" className="flex flex-col gap-2 border-t border-line px-4 py-3">
            <p id="setup-ollama-label" className="mb-1 text-sm font-medium">
              {t('setup.plan.ollama')}
            </p>
            {data.target && (
              <label className="flex items-center gap-2">
                <input type="radio" name="setup-ollama" checked={mode === 'managed'} onChange={() => setMode('managed')} className="accent-accent" />
                {t('setup.plan.ollama.managed')}
              </label>
            )}
            {data.existingOllama && (
              <label className="flex items-start gap-2">
                <input type="radio" name="setup-ollama" checked={mode === 'existing'} onChange={() => setMode('existing')} className="mt-1 accent-accent" />
                <span>
                  {t('setup.plan.ollama.existing', { url: data.existingOllama.url })}
                  <span className="block text-sm text-fg-muted">{t('setup.plan.ollama.existingHelp', { models: modelNames })}</span>
                </span>
              </label>
            )}
            {!data.target && <p className="text-sm text-warning">{t('setup.plan.unsupported')}</p>}
          </div>
        )}
        <div className="border-t border-line">
          <PlanItems plan={current} />
        </div>
        {mode === 'managed' && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2.5">
            <span className="font-medium">{t('setup.plan.modelsDir')}</span>
            <code className="min-w-0 flex-1 truncate text-sm" data-testid="setup-models-dir" title={data.modelsDir}>
              {data.modelsDir}
            </code>
            {data.freeBytes !== null && <span className="text-sm text-fg-muted">{t('setup.plan.modelsDir.free', { free: bytes(data.freeBytes) })}</span>}
            <Button size="sm" disabled={chooseDir.isPending} onClick={() => chooseDir.mutate()}>
              <FolderOpen aria-hidden="true" />
              {t('setup.plan.modelsDir.change')}
            </Button>
          </div>
        )}
        <div className="flex flex-col gap-2 border-t border-line px-4 py-3">
          <p data-testid="setup-total">{current.downloadBytes === 0 ? t('setup.plan.nothing') : summary(current)}</p>
          {lowDisk && (
            <p className="flex gap-2 text-sm text-warning">
              <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {t('setup.plan.lowDisk', { free: bytes(data.freeBytes), disk: bytes(current.diskBytes) })}
            </p>
          )}
          {(plan.error || install.error || chooseDir.error) && (
            <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-danger">
              {errorText(install.error ?? plan.error ?? chooseDir.error)}
            </p>
          )}
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="ghost" onClick={onBack}>
              {t('setup.plan.back')}
            </Button>
            <Button
              variant="primary"
              disabled={!request || install.isPending || cannotInstall || !!plan.error}
              onClick={() => request && install.mutate(request, { onSuccess: onInstalling })}
            >
              {t('setup.plan.install')}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------- the install

const STEP_ICON: Record<StepState, { icon: LucideIcon; tone: string; spin?: boolean }> = {
  pending: { icon: CircleDashed, tone: 'text-fg-subtle' },
  running: { icon: LoaderCircle, tone: 'text-accent', spin: true },
  done: { icon: CircleCheck, tone: 'text-success' },
  skipped: { icon: SkipForward, tone: 'text-fg-subtle' },
  failed: { icon: CircleX, tone: 'text-danger' },
  paused: { icon: Pause, tone: 'text-warning' },
};

function Bar({ done, total, label }: { done: number; total: number; label: string }): React.JSX.Element {
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
      <div className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${percent}%` }} />
    </div>
  );
}

function StepRow({ step }: { step: Step }): React.JSX.Element {
  const { icon: Icon, tone, spin } = STEP_ICON[step.state];
  const showBytes = step.bytesTotal !== undefined && step.bytesTotal > 0 && (step.state === 'running' || step.state === 'paused');
  return (
    <li className="flex gap-3 border-b border-line px-4 py-2.5 last:border-0" data-step={step.id} data-state={step.state}>
      <Icon aria-hidden="true" className={cn('mt-0.5 size-4 shrink-0', tone, spin && 'animate-spin [animation-duration:1.6s]')} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-baseline justify-between gap-3">
          <span className="font-medium">{step.label}</span>
          <span className="shrink-0 text-sm text-fg-muted">{tDynamic(`setup.install.step.${step.state}`, step.state)}</span>
        </div>
        {step.detail && <span className="truncate text-sm text-fg-muted">{step.detail}</span>}
        {showBytes && (
          <>
            <Bar done={step.bytesDone ?? 0} total={step.bytesTotal ?? 0} label={step.label} />
            <span className="text-xs text-fg-subtle">
              {t('setup.install.of', { done: bytes(step.bytesDone ?? 0), total: bytes(step.bytesTotal) })}
              {step.rate !== undefined && step.state === 'running' && ` · ${rate(step.rate)}`}
            </span>
          </>
        )}
      </div>
    </li>
  );
}

function InstallStage({ progress, onContinue, onReplan }: { progress: Progress | null; onContinue(): void; onReplan(): void }): React.JSX.Element {
  const control = useControl();
  if (!progress) return <LoadingRows />;
  const status = progress.status;
  return (
    <Card aria-labelledby="setup-install" data-testid="setup-install" data-status={status}>
      <CardHeader
        id="setup-install"
        title={t('setup.install.heading')}
        actions={
          <>
            {isActive(progress) && (
              <Button size="sm" disabled={status === 'pausing' || control.isPending} onClick={() => control.mutate('pause')}>
                <Pause aria-hidden="true" />
                {t('setup.install.pause')}
              </Button>
            )}
            {(status === 'paused' || status === 'failed') && (
              <Button size="sm" variant="primary" disabled={control.isPending} onClick={() => control.mutate('resume')}>
                <Play aria-hidden="true" />
                {status === 'failed' ? t('setup.install.retry') : t('setup.install.resume')}
              </Button>
            )}
            {(isActive(progress) || status === 'paused' || status === 'failed') && (
              <Button size="sm" variant="ghost" disabled={control.isPending} onClick={() => control.mutate('cancel')}>
                {t('setup.install.cancel')}
              </Button>
            )}
          </>
        }
      />
      <p className="border-b border-line px-4 py-2.5" role="status" data-testid="setup-install-status">
        {t(`setup.install.status.${status}` as MessageKey)}
        {isActive(progress) && <span className="block text-sm text-fg-muted">{t('setup.install.leave')}</span>}
      </p>
      {progress.error && status === 'failed' && (
        <p role="alert" className="mx-4 my-3 rounded-md bg-danger-subtle px-3 py-2 text-danger" data-testid="setup-install-error" data-code={progress.error.code}>
          {progress.error.message}
        </p>
      )}
      <ul>
        {progress.steps.map((step) => (
          <StepRow key={step.id} step={step} />
        ))}
      </ul>
      {(status === 'done' || status === 'cancelled' || status === 'failed') && (
        <div className="flex flex-wrap justify-end gap-2 border-t border-line px-4 py-3">
          {status !== 'done' && (
            <Button variant="ghost" onClick={onReplan}>
              {t('setup.install.restart')}
            </Button>
          )}
          {status === 'done' && (
            <Button variant="primary" onClick={onContinue} data-autofocus>
              {t('setup.install.continue')}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------- apply and done

function ApplyStage({ onDone }: { onDone(applied: boolean): void }): React.JSX.Element {
  const view = useSetupView();
  const apply = useApplyPolicy();
  const change = view.data?.policy ?? null;
  if (view.error) return <ErrorState error={view.error} onRetry={() => void view.refetch()} />;
  if (!view.data) return <LoadingRows />;
  return (
    <Card aria-labelledby="setup-apply" data-testid="setup-apply">
      <CardHeader id="setup-apply" title={t('setup.apply.heading')} />
      <div className="flex flex-col gap-3 px-4 py-3">
        <p>{t('setup.apply.body')}</p>
        {change === null ? (
          <p className="text-fg-muted">{t('async.offline.body')}</p>
        ) : change.applied ? (
          <p className="inline-flex items-center gap-2 text-success" data-testid="setup-applied">
            <CircleCheck aria-hidden="true" className="size-4" />
            {t('setup.apply.applied')}
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="text-sm font-medium text-fg-muted">{t('setup.apply.before')}</h3>
              <pre tabIndex={0} className="max-h-72 overflow-auto rounded-md border border-line bg-panel p-3 text-sm whitespace-pre-wrap">{change.before ?? t('setup.apply.none')}</pre>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="text-sm font-medium text-fg-muted">{t('setup.apply.after')}</h3>
              <pre tabIndex={0} className="max-h-72 overflow-auto rounded-md border border-accent bg-accent-subtle p-3 text-sm whitespace-pre-wrap" data-testid="setup-policy-after">
                {change.after}
              </pre>
            </div>
          </div>
        )}
        {apply.error && (
          <p role="alert" className="rounded-md bg-danger-subtle px-3 py-2 text-danger">
            {errorText(apply.error)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {change?.applied ? (
            <Button variant="primary" onClick={() => onDone(true)}>
              {t('setup.install.continue')}
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onDone(false)}>
                {t('setup.apply.later')}
              </Button>
              <Button
                variant="primary"
                disabled={change === null || apply.isPending}
                onClick={() => apply.mutate(undefined, { onSuccess: () => onDone(true) })}
              >
                {t('setup.apply.apply')}
              </Button>
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

function DoneStage({ applied }: { applied: boolean }): React.JSX.Element {
  return (
    <Card aria-labelledby="setup-done" className="mx-auto max-w-2xl" data-testid="setup-done" data-applied={applied}>
      <div className="flex flex-col gap-3 px-6 py-6">
        <CircleCheck aria-hidden="true" className="size-8 text-success" strokeWidth={1.5} />
        <h2 id="setup-done" className="text-lg font-semibold">
          {t('setup.done.heading')}
        </h2>
        <p>{applied ? t('setup.done.body') : t('setup.done.notApplied')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button asChild variant="primary">
            <Link to="/">{t('setup.done.home')}</Link>
          </Button>
          <Button asChild>
            <Link to="/editor">{t('setup.done.editor')}</Link>
          </Button>
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------- the screen

export function SetupScreen(): React.JSX.Element {
  const view = useSetupView();
  const pushed = useProgressStore((s) => s.progress);
  const progress = pushed ?? view.data?.progress ?? null;
  const [stage, setStage] = useState<Stage | null>(null);
  const [applied, setApplied] = useState(false);
  const forgetScan = useForgetScan();

  // Where to start: an install that is running or stopped part-way, a policy change waiting, or the beginning.
  useEffect(() => {
    if (stage !== null || !view.data) return;
    const p = view.data.progress;
    const waiting = view.data.policy !== null && !view.data.policy.applied;
    if (p.status === 'done') setStage(waiting ? 'apply' : 'welcome');
    else if (p.status !== 'idle' && p.status !== 'cancelled') setStage('install');
    else if (view.data.status === 'incomplete' && waiting && view.data.models.length > 0) setStage('apply');
    else setStage('welcome');
  }, [view.data, stage]);

  let body: ReactNode;
  if (view.error) body = <ErrorState error={view.error} onRetry={() => void view.refetch()} />;
  else if (stage === null) body = <LoadingRows />;
  else if (stage === 'welcome') body = <Welcome
        onStart={() => {
          forgetScan();
          setStage('plan');
        }}
      />;
  else if (stage === 'plan') body = <PlanStage onBack={() => setStage('welcome')} onInstalling={() => setStage('install')} />;
  else if (stage === 'install') body = <InstallStage progress={progress} onContinue={() => setStage('apply')} onReplan={() => setStage('plan')} />;
  else if (stage === 'apply')
    body = (
      <ApplyStage
        onDone={(done) => {
          setApplied(done);
          setStage('done');
        }}
      />
    );
  else body = <DoneStage applied={applied} />;

  return (
    <Page title={t('setup.title')} description={stage && <Stepper stage={stage} />}>
      <div className="mx-auto flex max-w-4xl flex-col gap-4 p-6" data-testid="setup" data-stage={stage ?? ''}>
        {body}
      </div>
    </Page>
  );
}
