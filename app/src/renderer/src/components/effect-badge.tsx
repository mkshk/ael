// Effect badges: the product's signature (plan section 7.2). The same icon, label and
// colour everywhere: approvals, the roster, run nodes. Never colour alone.
import { Eye, Globe, PenLine, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { Effect } from '../../../shared/views';
import { t } from '../i18n';
import { cn } from '../lib/cn';
import { Badge, type Tone } from './ui/badge';

export const EFFECT_STYLE: Record<Effect, { icon: LucideIcon; tone: Tone }> = {
  read: { icon: Eye, tone: 'info' },
  write: { icon: PenLine, tone: 'warning' },
  external: { icon: Globe, tone: 'violet' },
  irreversible: { icon: TriangleAlert, tone: 'danger' },
};

export function EffectBadge({ effect, className }: { effect: Effect; className?: string }): React.JSX.Element {
  const { icon: Icon, tone } = EFFECT_STYLE[effect];
  return (
    <Badge tone={tone} className={cn(className)} title={t(`effect.${effect}.help`)} data-effect={effect}>
      <Icon aria-hidden="true" />
      {t(`effect.${effect}`)}
    </Badge>
  );
}
