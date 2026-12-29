// Routes, with hash history (the app is served from app://ael/index.html, so the path stays
// fixed and only the hash changes; in-page navigation never reaches the main process's
// navigation guard).
import { createHashHistory, createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet, redirect, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { z } from 'zod';
import { DocumentIdSchema } from '../../shared/editor';
import { ThreadIdSchema } from '../../shared/tasks';
import { TriggerKindSchema } from '../../shared/automations';
import { TableNameSchema } from '../../shared/packs';
import { runStatuses } from '../../shared/views';
import { CommandPalette } from './components/command-palette';
import { AccountBanner } from './components/account-banner';
import { EngineBanner } from './components/engine-banner';
import { RemoteBanner } from './components/remote-banner';
import { useCloudEvents } from './lib/cloud';
import { useSearchEvents } from './lib/search';
import { useAccountsEvents } from './lib/accounts';
import { useComputerEvents } from './lib/computer';
import { useModulesEvents } from './lib/modules';
import { usePacksEvents } from './lib/packs';
import { useTasksEvents } from './lib/tasks';
import { useLinkedInEvents } from './lib/linkedin';
import { useBrowsingEvents } from './lib/browsing';
import { useUpdatesEvents } from './lib/updates';
import { useBackupsEvents } from './lib/backups';
import { ModulesScreen } from './screens/modules';
import { PacksScreen } from './screens/packs';
import { TasksScreen } from './screens/tasks';
import { Rail } from './components/rail';
import { TooltipProvider } from './components/ui/tooltip';
import { ApprovalsScreen } from './screens/approvals';
import { EditorScreen } from './screens/editor';
import { HomeScreen } from './screens/home';
import { RunDetailScreen } from './screens/run-detail';
import { RunsScreen } from './screens/runs';
import { SettingsScreen } from './screens/settings';
import { AutomationsScreen } from './screens/automations';
import { useAutomationsEvents } from './lib/automations';
import { useIntegrationsEvents } from './lib/integrations';
import { useConnectorsEvents } from './lib/connectors';
import { SetupScreen } from './screens/setup';
import { SignInScreen } from './screens/sign-in';
import { useAuthView } from './lib/auth';
import { t } from './i18n';
import { MemoryScreen } from './screens/memory';
import { DocsScreen } from './screens/docs';
import { ToolsScreen } from './screens/tools';
import { WorkspaceScreen } from './screens/workspace';
import { useWorkspaceEvents } from './lib/workspace';

/** Once per app start: a fresh install opens on the setup wizard instead of Home. */
let firstRunChecked = false;

function useFirstRunSetup(): void {
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    if (firstRunChecked) return;
    firstRunChecked = true;
    void window.ael.setup.view().then((result) => {
      if (result.ok && result.value.status === 'new' && path === '/') void navigate({ to: '/setup' });
    });
  }, [navigate, path]);
}

/**
 * Sign-in first (docs/desktop-app.md, "Accounts"): a build with sign-in shows the app only to a
 * signed-in account. The main process reloads the window whenever the account changes.
 */
function Shell(): React.JSX.Element {
  const auth = useAuthView();
  if (auth.isPending) return <div className="h-full bg-panel" aria-busy="true" />;
  if (auth.error) {
    return (
      <main id="main" role="alert" className="grid h-full place-items-center p-6 text-fg-muted">
        {t('auth.loadFailed', { error: auth.error.message })}
      </main>
    );
  }
  if (auth.data.configured && auth.data.state !== 'signed-in') return <SignInScreen view={auth.data} />;
  return <AppShell />;
}

function AppShell(): React.JSX.Element {
  useFirstRunSetup();
  useWorkspaceEvents();
  useCloudEvents();
  useSearchEvents();
  useAccountsEvents();
  useIntegrationsEvents();
  useConnectorsEvents();
  useAutomationsEvents();
  useComputerEvents();
  usePacksEvents();
  useModulesEvents();
  useTasksEvents();
  useLinkedInEvents();
  useBrowsingEvents();
  useUpdatesEvents();
  useBackupsEvents();
  return (
    <TooltipProvider delayDuration={500}>
      <div className="flex h-full">
        <Rail />
        <main id="main" className="flex min-w-0 flex-1 flex-col">
          <AccountBanner />
          <EngineBanner />
          <RemoteBanner />
          <div className="min-h-0 flex-1">
            <Outlet />
          </div>
        </main>
      </div>
      <CommandPalette />
    </TooltipProvider>
  );
}

const rootRoute = createRootRoute({ component: Shell });

const homeRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: HomeScreen });

const editorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/editor',
  validateSearch: z.object({ doc: DocumentIdSchema.optional().catch(undefined) }),
  component: EditorScreen,
});

const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: '/workspace', component: WorkspaceScreen });

const runsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/runs',
  validateSearch: z.object({
    status: z.enum(runStatuses).optional().catch(undefined),
    q: z.string().max(200).optional().catch(undefined),
  }),
  component: RunsScreen,
});

const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/runs/$runId',
  validateSearch: z.object({ node: z.string().max(512).optional().catch(undefined) }),
  component: RunDetailScreen,
});

const approvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/approvals',
  validateSearch: z.object({
    run: z.string().max(64).optional().catch(undefined),
    node: z.string().max(512).optional().catch(undefined),
  }),
  component: ApprovalsScreen,
});

const toolsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tools',
  validateSearch: z.object({
    category: z.string().max(64).optional().catch(undefined),
    q: z.string().max(200).optional().catch(undefined),
  }),
  component: ToolsScreen,
});

const memoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/memory',
  validateSearch: z.object({ collection: z.string().max(128).optional().catch(undefined) }),
  component: MemoryScreen,
});

const docsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/docs', component: DocsScreen });

const docRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/docs/$docId',
  params: {
    parse: ({ docId }) => {
      if (!/^d[0-9a-z]{10}$/.test(docId)) throw redirect({ to: '/docs' });
      return { docId };
    },
    stringify: ({ docId }) => ({ docId }),
  },
  // Plate and Yjs load with the first document opened, not with the app.
  component: lazyRouteComponent(() => import('./screens/doc'), 'DocScreen'),
});

const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: '/settings', component: SettingsScreen });

const automationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/automations',
  // A pack's suggested automation (Packs → "Set up") opens the form with it filled in.
  validateSearch: z.object({
    workflow: z.string().max(4096).optional().catch(undefined),
    kind: TriggerKindSchema.optional().catch(undefined),
    entry: z.string().max(200).optional().catch(undefined),
    schedule: z.string().max(200).optional().catch(undefined),
    pattern: z.string().max(200).optional().catch(undefined),
    input: z.string().max(200).optional().catch(undefined),
    name: z.string().max(64).optional().catch(undefined),
  }),
  component: AutomationsScreen,
});

const packsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/packs',
  validateSearch: z.object({
    tab: z.enum(['tables']).optional().catch(undefined),
    table: TableNameSchema.optional().catch(undefined),
  }),
  component: PacksScreen,
});

const modulesRoute = createRoute({ getParentRoute: () => rootRoute, path: '/modules', component: ModulesScreen });

const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/tasks',
  validateSearch: z.object({ thread: ThreadIdSchema.optional().catch(undefined) }),
  component: TasksScreen,
});

// The Assistant became Tasks in M13 (decision 0022): old links land there.
const assistantRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/assistant',
  beforeLoad: () => {
    throw redirect({ to: '/tasks', search: {} });
  },
});

const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: '/setup', component: SetupScreen });

const routeTree = rootRoute.addChildren([homeRoute, tasksRoute, assistantRoute, editorRoute, workspaceRoute, runsRoute, runRoute, approvalsRoute, toolsRoute, packsRoute, modulesRoute, memoryRoute, docsRoute, docRoute, automationsRoute, settingsRoute, setupRoute]);

export const router = createRouter({ routeTree, history: createHashHistory(), scrollRestoration: false });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
