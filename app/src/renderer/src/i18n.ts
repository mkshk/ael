// Every string the UI shows goes through t() (plan section 7.3). English only for now;
// other languages add a dictionary with the same keys.
const en = {
  'app.tagline': 'Agent Execution Language',
  'app.loading': 'Loading…',
  'engine.heading': 'Engine',
  'engine.state.stopped': 'Stopped',
  'engine.state.starting': 'Starting…',
  'engine.state.ready': 'Running',
  'engine.state.restarting': 'Restarting…',
  'engine.state.failed': 'Not running',
  'engine.state.stopping': 'Stopping…',
  'engine.version': 'Engine {version}, {irVersion}',
  'engine.pid': 'Process {pid}',
  'engine.restarts': 'Automatic restarts: {count}',
  'engine.retryIn': 'Next attempt in {seconds} s.',
  'engine.lastError': 'Last problem: {error}',
  'engine.failedHelp':
    'AEL stopped trying to start the engine. Your runs and settings are kept. Restart it, or open the log folder to see what happened.',
  'action.restart': 'Restart engine',
  'action.openLogs': 'Open log folder',
  'about.version': 'AEL {version}',
  'about.development': 'development build',
  'about.runtime': 'Electron {electron} on {platform}-{arch}',
  'about.data': 'Data folder: {path}',
} as const;

export type MessageKey = keyof typeof en;

export function t(key: MessageKey, vars: Record<string, string | number> = {}): string {
  return en[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

export const messages: Readonly<Record<MessageKey, string>> = en;
