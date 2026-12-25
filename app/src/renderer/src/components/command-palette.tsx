// The command palette (Ctrl+K or Cmd+K): every screen and the common actions, plus pending
// approvals and recent runs (plan section 7.3).
import { useNavigate } from '@tanstack/react-router';
import { Command } from 'cmdk';
import { Blocks, BotMessageSquare, BrainCircuit, CalendarClock, FileCode, FilePlus, FolderCode, FolderOpen, Hand, House, Inbox, ListTree, Monitor, Moon, Package, Puzzle, RefreshCw, Rows3, ScrollText, Settings, Sparkles, Sun, Table2, type LucideIcon } from 'lucide-react';
import { useEffect } from 'react';
import { create } from 'zustand';
import { t } from '../i18n';
import { useApprovals, useRuns } from '../lib/api';
import { densities, themes, useAppearance } from '../lib/appearance';
import { useOpenDocuments } from '../lib/editor';
import { timeAgo } from '../lib/format';
import { useEngineStore } from '../lib/engine';
import { StateIcon } from './status-badge';
import { Modal } from './ui/modal';

interface PaletteStore {
  open: boolean;
  setOpen(open: boolean): void;
}

export const usePalette = create<PaletteStore>((set) => ({ open: false, setOpen: (open) => set({ open }) }));

const THEME_ICONS: Record<(typeof themes)[number], LucideIcon> = { system: Monitor, light: Sun, dark: Moon };

function Item({ icon: Icon, children, onSelect, value }: { icon?: LucideIcon; children: React.ReactNode; onSelect: () => void; value: string }): React.JSX.Element {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex h-9 cursor-default items-center gap-2.5 rounded-md px-2.5 text-fg-muted data-[selected=true]:bg-hover data-[selected=true]:text-fg [&_svg]:size-4 [&_svg]:shrink-0"
    >
      {Icon && <Icon aria-hidden="true" />}
      {children}
    </Command.Item>
  );
}

const group = 'px-1 py-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-fg-subtle';

export function CommandPalette(): React.JSX.Element {
  const { open, setOpen } = usePalette();
  const navigate = useNavigate();
  const runs = useRuns();
  const approvals = useApprovals();
  const { setTheme, setDensity } = useAppearance();
  const files = useOpenDocuments();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(!usePalette.getState().open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);

  const run = (action: () => unknown) => () => {
    setOpen(false);
    void action();
  };
  const workflowOf = new Map((runs.data ?? []).map((r) => [r.id, r.workflow]));

  return (
    <Modal open={open} onClose={() => setOpen(false)} label={t('palette.label')} className="mt-[12vh] mb-auto w-[min(600px,calc(100vw-48px))]">
      <Command label={t('palette.label')} loop>
        <Command.Input
          data-autofocus
          placeholder={t('palette.placeholder')}
          className="h-12 w-full border-b border-line bg-transparent px-4 text-md text-fg outline-none placeholder:text-fg-subtle"
        />
        <Command.List className="max-h-[min(420px,60vh)] overflow-auto p-1">
          <Command.Empty className="px-4 py-6 text-center text-fg-muted">{t('palette.empty')}</Command.Empty>
          <Command.Group heading={t('palette.navigate')} className={group}>
            <Item value={`${t('nav.home')} nav`} icon={House} onSelect={run(() => navigate({ to: '/' }))}>{t('nav.home')}</Item>
            <Item value={`${t('nav.assistant')} nav`} icon={BotMessageSquare} onSelect={run(() => navigate({ to: '/assistant' }))}>{t('nav.assistant')}</Item>
            <Item value={`${t('nav.editor')} nav`} icon={FileCode} onSelect={run(() => navigate({ to: '/editor' }))}>{t('nav.editor')}</Item>
            <Item value={`${t('nav.workspace')} nav`} icon={FolderCode} onSelect={run(() => navigate({ to: '/workspace' }))}>{t('nav.workspace')}</Item>
            <Item value={`${t('nav.runs')} nav`} icon={ListTree} onSelect={run(() => navigate({ to: '/runs' }))}>{t('nav.runs')}</Item>
            <Item value={`${t('nav.approvals')} nav`} icon={Inbox} onSelect={run(() => navigate({ to: '/approvals' }))}>{t('nav.approvals')}</Item>
            <Item value={`${t('nav.tools')} nav`} icon={Blocks} onSelect={run(() => navigate({ to: '/tools' }))}>{t('nav.tools')}</Item>
            <Item value={`${t('nav.packs')} nav`} icon={Package} onSelect={run(() => navigate({ to: '/packs' }))}>{t('nav.packs')}</Item>
            <Item value={`${t('nav.modules')} nav`} icon={Puzzle} onSelect={run(() => navigate({ to: '/modules' }))}>{t('nav.modules')}</Item>
            <Item value={`${t('nav.memory')} nav`} icon={BrainCircuit} onSelect={run(() => navigate({ to: '/memory' }))}>{t('nav.memory')}</Item>
            <Item value={`${t('nav.automations')} nav`} icon={CalendarClock} onSelect={run(() => navigate({ to: '/automations' }))}>{t('nav.automations')}</Item>
            <Item value={`${t('nav.settings')} nav`} icon={Settings} onSelect={run(() => navigate({ to: '/settings' }))}>{t('nav.settings')}</Item>
          </Command.Group>
          {(approvals.data?.length ?? 0) > 0 && (
            <Command.Group heading={t('palette.approvals')} className={group}>
              {approvals.data!.map((a) => (
                <Item
                  key={`${a.runId}/${a.node}`}
                  value={`${t('palette.review', { capability: a.capability.split('@')[0] ?? a.capability, workflow: workflowOf.get(a.runId) ?? a.runId })} ${a.runId} ${a.node}`}
                  icon={Hand}
                  onSelect={run(() => navigate({ to: '/approvals', search: { run: a.runId, node: a.node } }))}
                >
                  {t('palette.review', { capability: a.capability.split('@')[0] ?? a.capability, workflow: workflowOf.get(a.runId) ?? a.runId })}
                </Item>
              ))}
            </Command.Group>
          )}
          {(runs.data?.length ?? 0) > 0 && (
            <Command.Group heading={t('palette.runs')} className={group}>
              {runs.data!.slice(0, 8).map((r) => (
                <Item key={r.id} value={`${r.workflow} ${r.id} run`} onSelect={run(() => navigate({ to: '/runs/$runId', params: { runId: r.id } }))}>
                  <StateIcon state={r.status} />
                  <span className="truncate">{r.workflow}</span>
                  <span className="ml-auto text-sm text-fg-subtle">{timeAgo(r.createdAt)}</span>
                </Item>
              ))}
            </Command.Group>
          )}
          <Command.Group heading={t('palette.actions')} className={group}>
            <Item value={t('palette.newWorkflow')} icon={FilePlus} onSelect={run(() => files.create())}>{t('palette.newWorkflow')}</Item>
            <Item value={t('palette.openWorkflow')} icon={FolderOpen} onSelect={run(() => files.open())}>{t('palette.openWorkflow')}</Item>
            <Item value={t('palette.tables')} icon={Table2} onSelect={run(() => navigate({ to: '/packs', search: { tab: 'tables' } }))}>{t('palette.tables')}</Item>
            <Item value={t('palette.setup')} icon={Sparkles} onSelect={run(() => navigate({ to: '/setup' }))}>{t('palette.setup')}</Item>
            {themes.map((theme) => (
              <Item key={theme} value={t('palette.theme', { theme: t(`theme.${theme}`) })} icon={THEME_ICONS[theme]} onSelect={run(() => setTheme(theme))}>
                {t('palette.theme', { theme: t(`theme.${theme}`) })}
              </Item>
            ))}
            {densities.map((density) => (
              <Item key={density} value={t('palette.density', { density: t(`density.${density}`) })} icon={Rows3} onSelect={run(() => setDensity(density))}>
                {t('palette.density', { density: t(`density.${density}`) })}
              </Item>
            ))}
            <Item
              value={t('action.restart')}
              icon={RefreshCw}
              onSelect={run(async () => useEngineStore.getState().set(await window.ael.engine.restart()))}
            >
              {t('action.restart')}
            </Item>
            <Item value={t('action.openLogs')} icon={ScrollText} onSelect={run(() => window.ael.app.openLogs())}>{t('action.openLogs')}</Item>
            <Item value={t('action.openData')} icon={FolderOpen} onSelect={run(() => window.ael.app.openDataFolder())}>{t('action.openData')}</Item>
          </Command.Group>
        </Command.List>
      </Command>
    </Modal>
  );
}
