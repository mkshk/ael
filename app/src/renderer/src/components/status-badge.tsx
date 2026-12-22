// Run statuses and node states, each with an icon and a label.
import { Ban, CircleCheck, CircleDashed, CircleX, Hand, LoaderCircle, SkipForward, type LucideIcon } from 'lucide-react';
import type { NodeState, RunStatus } from '../../../shared/views';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { Badge, type Tone } from './ui/badge';

type AnyState = RunStatus | NodeState;

export const STATE_STYLE: Record<AnyState, { icon: LucideIcon; tone: Tone; spin?: boolean }> = {
  pending: { icon: CircleDashed, tone: 'neutral' },
  running: { icon: LoaderCircle, tone: 'accent', spin: true },
  waiting: { icon: Hand, tone: 'warning' },
  succeeded: { icon: CircleCheck, tone: 'success' },
  failed: { icon: CircleX, tone: 'danger' },
  skipped: { icon: SkipForward, tone: 'neutral' },
  cancelled: { icon: Ban, tone: 'neutral' },
};

export function StateIcon({ state, className }: { state: AnyState; className?: string }): React.JSX.Element {
  const { icon: Icon, spin } = STATE_STYLE[state];
  return <Icon aria-hidden="true" className={cn(spin && 'animate-spin [animation-duration:1.6s]', className)} />;
}

/** `kind` picks the wording: run statuses and node states differ slightly. */
export function StatusBadge({ state, kind = 'run', className }: { state: AnyState; kind?: 'run' | 'node'; className?: string }): React.JSX.Element {
  const label = kind === 'run' && state in { running: 1, waiting: 1, succeeded: 1, failed: 1, cancelled: 1 } ? t(`status.${state as RunStatus}`) : t(`state.${state as NodeState}`);
  return (
    <Badge tone={STATE_STYLE[state].tone} className={className} data-state={state}>
      <StateIcon state={state} />
      {label}
    </Badge>
  );
}
