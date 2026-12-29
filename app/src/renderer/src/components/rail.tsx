// The left rail (plan section 7.1), with only the screens that exist so far. Pinned at the
// bottom: a notice when a new version of AEL is out, the approvals inbox with its badge, and the
// engine's status.
import { Link } from '@tanstack/react-router';
import { Blocks, MessagesSquare, BrainCircuit, CalendarClock, CircleArrowUp, FileCode, FileText, FolderCode, House, Inbox, ListTree, Package, Puzzle, Search, Settings, type LucideIcon } from 'lucide-react';
import { t, tn } from '../i18n';
import { useApprovals } from '../lib/api';
import { cn } from '../lib/cn';
import { useEngineStatus } from '../lib/engine';
import { useUpdatesInfo } from '../lib/updates';
import { usePalette } from './command-palette';
import { Kbd, modKey } from './ui/kbd';
import { Tooltip } from './ui/tooltip';

/** Below this window width the rail shows icons only (labels stay for screen readers). */
const narrow = 'max-[960px]:sr-only';

function NavItem({ to, icon: Icon, label, badge, exact }: { to: '/' | '/tasks' | '/editor' | '/workspace' | '/runs' | '/tools' | '/packs' | '/modules' | '/memory' | '/docs' | '/automations' | '/settings' | '/approvals'; icon: LucideIcon; label: string; badge?: { count: number; label: string }; exact?: boolean }): React.JSX.Element {
  return (
    <li>
      <Tooltip content={badge && badge.count > 0 ? `${label}: ${badge.label}` : label}>
        <Link
          to={to}
          activeOptions={{ exact: exact ?? false }}
          className={cn(
            'relative flex h-8 items-center gap-2.5 rounded-md px-2.5 text-fg-muted hover:bg-hover hover:text-fg compact:h-7',
            'data-[status=active]:bg-active data-[status=active]:font-medium data-[status=active]:text-fg',
            'max-[960px]:justify-center max-[960px]:px-0',
          )}
        >
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          <span className={cn('truncate', narrow)}>{label}</span>
          {/* the name comes from the text, so it holds what is shown (WCAG 2.5.3); the count is read out in words */}
          {badge && badge.count > 0 && <span className="sr-only">, {badge.label}</span>}
          {badge && badge.count > 0 && (
            <span
              data-testid={`${to.slice(1)}-badge`}
              className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-warning-subtle px-1.5 text-xs font-semibold text-warning max-[960px]:absolute max-[960px]:-top-1 max-[960px]:right-0.5 max-[960px]:h-4 max-[960px]:min-w-4 max-[960px]:px-1"
              aria-hidden="true"
            >
              {badge.count}
            </span>
          )}
        </Link>
      </Tooltip>
    </li>
  );
}

function EngineIndicator(): React.JSX.Element {
  const status = useEngineStatus();
  const state = status?.state ?? 'starting';
  const tone =
    state === 'ready' ? 'bg-success' : state === 'failed' || state === 'stopped' ? 'bg-danger' : 'bg-warning';
  const label = t('engine.status', { state: t(`engine.state.${state}`) });
  return (
    <Tooltip content={status?.version ? `${label} · ${status.version}` : label}>
      <Link
        to="/settings"
        hash="engine"
        data-testid="engine-state"
        data-state={state}
        className="flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm text-fg-muted hover:bg-hover hover:text-fg max-[960px]:justify-center max-[960px]:px-0"
      >
        <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', tone, state !== 'ready' && 'animate-pulse')} />
        <span className={cn('truncate', narrow)}>{label}</span>
      </Link>
    </Tooltip>
  );
}

/** Shown while a newer AEL is available or downloaded; it leads to Settings → Updates. */
function UpdateIndicator(): React.JSX.Element | null {
  const { data } = useUpdatesInfo();
  if (!data?.latest || (data.state !== 'available' && data.state !== 'ready' && data.state !== 'downloading')) return null;
  const label = t(data.state === 'ready' ? 'nav.updateReady' : 'nav.updateAvailable', { version: data.latest.version });
  return (
    <li>
      <Tooltip content={label}>
        <Link
          to="/settings"
          hash="updates"
          data-testid="update-indicator"
          data-state={data.state}
          className="flex h-8 items-center gap-2.5 rounded-md px-2.5 text-sm text-accent-text hover:bg-hover max-[960px]:justify-center max-[960px]:px-0"
        >
          <CircleArrowUp aria-hidden="true" className="size-4 shrink-0" />
          <span className={cn('truncate', narrow)}>{label}</span>
        </Link>
      </Tooltip>
    </li>
  );
}

export function Rail(): React.JSX.Element {
  const approvals = useApprovals();
  const pending = approvals.data?.length ?? 0;
  const openPalette = usePalette((s) => s.setOpen);
  return (
    <nav aria-label={t('nav.label')} className="flex w-rail shrink-0 flex-col gap-1 border-r border-line bg-panel px-3 pb-3 max-[960px]:w-14 max-[960px]:px-2">
      <div className="flex h-14 items-center gap-2 px-1.5 max-[960px]:justify-center max-[960px]:px-0">
        <span aria-hidden="true" className="grid size-7 place-items-center rounded-md bg-accent text-xs font-bold tracking-tight text-accent-fg">
          AEL
        </span>
        <span className={cn('font-semibold', narrow)}>{t('app.name')}</span>
      </div>
      <Tooltip content={t('nav.searchHint', { shortcut: `${modKey()}+K` })}>
        <button
          type="button"
          onClick={() => openPalette(true)}
          aria-keyshortcuts={modKey() === 'Ctrl' ? 'Control+K' : 'Meta+K'}
          className="mb-2 flex h-8 items-center gap-2 rounded-md border border-line bg-canvas px-2 text-sm text-fg-subtle hover:border-line-strong hover:text-fg-muted max-[960px]:justify-center max-[960px]:px-0"
        >
          <Search aria-hidden="true" className="size-4 shrink-0" />
          <span className={cn('truncate', narrow)}>{t('nav.search')}</span>
          <span aria-hidden="true" className="ml-auto flex gap-0.5 max-[960px]:hidden">
            <Kbd>{modKey()}</Kbd>
            <Kbd>K</Kbd>
          </span>
        </button>
      </Tooltip>
      <ul className="flex flex-col gap-0.5">
        <NavItem to="/" icon={House} label={t('nav.home')} exact />
        <NavItem to="/tasks" icon={MessagesSquare} label={t('nav.tasks')} />
        <NavItem to="/editor" icon={FileCode} label={t('nav.editor')} />
        <NavItem to="/workspace" icon={FolderCode} label={t('nav.workspace')} />
        <NavItem to="/runs" icon={ListTree} label={t('nav.runs')} />
        <NavItem to="/tools" icon={Blocks} label={t('nav.tools')} />
        <NavItem to="/packs" icon={Package} label={t('nav.packs')} />
        <NavItem to="/modules" icon={Puzzle} label={t('nav.modules')} />
        <NavItem to="/docs" icon={FileText} label={t('nav.docs')} />
        <NavItem to="/memory" icon={BrainCircuit} label={t('nav.memory')} />
        <NavItem to="/automations" icon={CalendarClock} label={t('nav.automations')} />
        <NavItem to="/settings" icon={Settings} label={t('nav.settings')} />
      </ul>
      <ul className="mt-auto flex flex-col gap-0.5 border-t border-line pt-2">
        <UpdateIndicator />
        <NavItem
          to="/approvals"
          icon={Inbox}
          label={t('nav.approvals')}
          badge={{ count: pending, label: tn('nav.approvalsWaiting', pending) }}
        />
        <li>
          <EngineIndicator />
        </li>
      </ul>
    </nav>
  );
}
