// Settings → API keys and Settings → MCP servers (docs/decisions/0014-integrations-and-triggers.md):
// the keys workflows send with http.request and MCP servers sign in with, the MCP servers whose tools
// workflows may use, what each tool does, and AEL's list of servers. Key values and sign-ins stay in
// the main process; this side only learns whether one is saved.
import { CircleCheck, Download, KeyRound, ListPlus, LogIn, LogOut, Pencil, Plus, RefreshCw, Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { EffectBadge } from '../components/effect-badge';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Modal } from '../components/ui/modal';
import { t, tn } from '../i18n';
import { useEngineReady } from '../lib/engine';
import { dateTime } from '../lib/format';
import {
  useAddFromCatalog,
  useCheckServer,
  useChooseMcpFolder,
  useIntegrationsInfo,
  useMcpCancelSignIn,
  useMcpSignIn,
  useMcpSignOut,
  useRemoveKey,
  useRemoveServer,
  useSaveKey,
  useSaveServer,
  useSetEffects,
  useSyncServer,
} from '../lib/integrations';
import {
  ApiKeySaveSchema,
  EffectSchema,

  McpServerSaveSchema,
  SERVER_NAME,
  type ApiKeySummary,
  type CatalogEntry,
  type Effect,
  type McpAuth,
  type McpServerSummary,
} from '../../../shared/integrations';

const lines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

function Field({ label, children, help }: { label: string; children: React.ReactNode; help?: string }): React.JSX.Element {
  return (
    <Row label={label}>
      <div className="flex flex-col gap-1.5">
        {children}
        {help && <p className="text-sm text-fg-muted">{help}</p>}
      </div>
    </Row>
  );
}

function Problem({ text, testid }: { text: string | null; testid: string }): React.JSX.Element | null {
  if (!text) return null;
  return (
    <p role="alert" className="px-4 py-2 text-sm text-danger" data-testid={testid}>
      {text}
    </p>
  );
}

// ---------------------------------------------------------------- API keys

function KeyForm({ current, onDone }: { current: ApiKeySummary | null; onDone(): void }): React.JSX.Element {
  const [name, setName] = useState(current?.name ?? '');
  const [urls, setUrls] = useState(current?.urls.join('\n') ?? '');
  const [header, setHeader] = useState(current?.header ?? 'Authorization');
  const [prefix, setPrefix] = useState(current?.prefix ?? 'Bearer ');
  const [env, setEnv] = useState(current?.env ?? '');
  const [secret, setSecret] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useSaveKey();
  const submit = (): void => {
    setInvalid(null);
    const parsed = ApiKeySaveSchema.safeParse({ name: name.trim(), urls: lines(urls), header: header.trim() || 'Authorization', prefix, ...(env.trim() ? { env: env.trim() } : {}), ...(secret ? { secret } : {}) });
    if (!parsed.success) {
      setInvalid(parsed.error.issues.some((i) => i.path[0] === 'env') ? t('settings.keys.envInvalid') : t('settings.keys.invalid'));
      return;
    }
    save.mutate(parsed.data, { onSuccess: onDone });
  };
  return (
    <form
      className="border-t border-line"
      aria-label={current ? t('settings.keys.edit', { name: current.name }) : t('settings.keys.add')}
      data-testid="key-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h3 className="px-4 pt-3 font-semibold">{current ? t('settings.keys.edit', { name: current.name }) : t('settings.keys.add')}</h3>
      <Field label={t('settings.keys.name')} help={current ? undefined : t('settings.keys.nameHelp')}>
        <Input className="w-48" aria-label={t('settings.keys.name')} value={name} disabled={!!current} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="weather" data-testid="key-name" />
      </Field>
      <Field label={t('settings.keys.urls')} help={t('settings.keys.urlsHelp')}>
        <textarea
          className="min-h-16 w-96 rounded-md border border-control-line bg-canvas px-2 py-1.5 font-mono text-sm"
          aria-label={t('settings.keys.urls')}
          spellCheck={false}
          value={urls}
          onChange={(e) => setUrls(e.target.value)}
          placeholder="https://api.example.com"
          data-testid="key-urls"
        />
      </Field>
      <Field label={t('settings.keys.header')} help={t('settings.keys.headerHelp')}>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="w-48"
            aria-label={t('settings.keys.header')}
            value={header}
            onChange={(e) => {
              const next = e.target.value;
              setHeader(next);
              if (next.trim().toLowerCase() !== 'authorization' && prefix === 'Bearer ') setPrefix('');
            }}
            data-testid="key-header"
          />
          <Input className="w-28" aria-label={t('settings.keys.prefix')} value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder={t('settings.keys.prefix')} data-testid="key-prefix" />
        </div>
      </Field>
      <Field label={t('settings.keys.env')} help={t('settings.keys.envHelp')}>
        <Input
          className="w-56 font-mono"
          aria-label={t('settings.keys.env')}
          spellCheck={false}
          value={env}
          onChange={(e) => setEnv(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_'))}
          placeholder="GITHUB_TOKEN"
          data-testid="key-env"
        />
      </Field>
      <Field label={t('settings.keys.value')} help={t('settings.keys.valueHelp')}>
        <Input
          type="password"
          className="w-72"
          autoComplete="off"
          aria-label={t('settings.keys.value')}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={current?.set ? t('settings.keys.keep') : ''}
          data-testid="key-value"
        />
      </Field>
      <Problem text={invalid ?? errorText(save.error)} testid="key-error" />
      <div className="flex gap-2 px-4 py-3">
        <Button type="submit" size="sm" variant="primary" disabled={save.isPending || !name.trim() || !urls.trim()} data-testid="key-save">
          {t('action.save')}
        </Button>
        <Button type="button" size="sm" onClick={onDone}>
          {t('action.cancel')}
        </Button>
      </div>
    </form>
  );
}

export function ApiKeys(): React.JSX.Element {
  const info = useIntegrationsInfo();
  const ready = useEngineReady();
  const remove = useRemoveKey();
  const [editing, setEditing] = useState<ApiKeySummary | 'new' | null>(null);
  const data = info.data;
  return (
    <Card aria-labelledby="settings-keys" id="keys-card" data-testid="settings-keys">
      <CardHeader
        id="settings-keys"
        title={t('settings.keys')}
        actions={
          <Button size="sm" onClick={() => setEditing('new')} disabled={!ready || editing !== null} data-testid="key-add">
            <Plus aria-hidden="true" />
            {t('settings.keys.add')}
          </Button>
        }
      />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.keys.intro')}</p>
      {data?.problem && <Problem text={data.problem} testid="keys-problem" />}
      {data && data.keys.length === 0 && editing === null && (
        <p className="px-4 py-3 text-sm text-fg-muted" data-testid="keys-empty">
          {t('settings.keys.none')}
        </p>
      )}
      <ul className="flex flex-col">
        {data?.keys.map((key) => (
          <li key={key.name} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line px-4 py-3 first:border-t-0" data-testid="key-row" data-name={key.name} data-set={key.set}>
            <KeyRound aria-hidden="true" className="size-4 text-fg-muted" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">{key.name}</p>
              <p className="truncate text-sm text-fg-muted">
                {t('settings.keys.where', { header: key.header, urls: key.urls.join(', ') })}
                {key.usedBy.length > 0 && <> · {t('settings.keys.usedBy', { servers: key.usedBy.join(', ') })}</>}
                {key.env && (
                  <>
                    {' · '}
                    <span data-testid="key-env-shown">{t('settings.keys.envShown', { env: key.env })}</span>
                  </>
                )}
              </p>
            </div>
            {key.set ? (
              <Badge tone="success">
                <CircleCheck aria-hidden="true" />
                {t('settings.keys.saved')}
              </Badge>
            ) : (
              <Badge tone="warning">{t('settings.keys.notSaved')}</Badge>
            )}
            <Button size="sm" variant="ghost" onClick={() => setEditing(key)} disabled={editing !== null} aria-label={t('settings.keys.edit', { name: key.name })}>
              <Pencil aria-hidden="true" />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => remove.mutate(key.name)} disabled={remove.isPending || key.usedBy.length > 0} aria-label={t('settings.keys.remove', { name: key.name })} data-testid="key-remove">
              <Trash2 aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      <Problem text={errorText(remove.error)} testid="key-remove-error" />
      {editing !== null && <KeyForm current={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      {data && !data.keysProtected && (
        <p className="inline-flex items-start gap-1.5 px-4 py-3 text-sm text-warning" data-testid="keys-unprotected">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.keys.unprotected')}
        </p>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------- MCP servers

interface ServerDraft {
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  url: string;
  auth: McpAuth;
  key: string;
  secret: string;
  clientId: string;
  timeout: string;
  trust: boolean;
}

function draftOf(server: McpServerSummary | null): ServerDraft {
  return {
    name: server?.name ?? '',
    transport: server?.transport ?? 'http',
    command: server?.command.join('\n') ?? '',
    url: server?.url ?? '',
    auth: server?.auth ?? 'none',
    key: server?.key ?? '',
    secret: '',
    clientId: '',
    timeout: server && server.timeoutMs !== 60_000 ? String(Math.round(server.timeoutMs / 1000)) : '',
    trust: server?.trustAnnotations ?? false,
  };
}

function ServerForm({ current, keys, onDone }: { current: McpServerSummary | null; keys: ApiKeySummary[]; onDone(): void }): React.JSX.Element {
  const [draft, setDraft] = useState<ServerDraft>(() => draftOf(current));
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useSaveServer();
  const set = <K extends keyof ServerDraft>(key: K, value: ServerDraft[K]): void => setDraft((d) => ({ ...d, [key]: value }));
  const knownKey = keys.some((k) => k.name === draft.key);
  const submit = (): void => {
    setInvalid(null);
    const parsed = McpServerSaveSchema.safeParse({
      name: draft.name.trim(),
      transport: draft.transport,
      ...(draft.transport === 'stdio' ? { command: lines(draft.command) } : { url: draft.url.trim() }),
      auth: draft.transport === 'stdio' ? 'none' : draft.auth,
      ...(draft.transport === 'http' && draft.auth === 'key' ? { key: draft.key.trim(), ...(draft.secret ? { secret: draft.secret } : {}) } : {}),
      ...(draft.transport === 'http' && draft.auth === 'oauth' ? { clientId: draft.clientId.trim() } : {}),
      ...(draft.timeout.trim() ? { timeoutS: Number(draft.timeout) } : {}),
      trustAnnotations: draft.trust,
    });
    if (!parsed.success) {
      setInvalid(t('settings.mcp.invalid'));
      return;
    }
    save.mutate(parsed.data, { onSuccess: onDone });
  };
  return (
    <form
      className="border-t border-line"
      aria-label={current ? t('settings.mcp.edit', { name: current.name }) : t('settings.mcp.addOwn')}
      data-testid="mcp-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h3 className="px-4 pt-3 font-semibold">{current ? t('settings.mcp.edit', { name: current.name }) : t('settings.mcp.addOwn')}</h3>
      <Field label={t('settings.mcp.name')} help={current ? undefined : t('settings.mcp.nameHelp')}>
        <Input className="w-48" aria-label={t('settings.mcp.name')} value={draft.name} disabled={!!current} onChange={(e) => set('name', e.target.value.toLowerCase())} placeholder="tracker" data-testid="mcp-name" />
      </Field>
      <Field label={t('settings.mcp.transport')}>
        <select aria-label={t('settings.mcp.transport')} className={selectClass} value={draft.transport} onChange={(e) => set('transport', e.target.value === 'stdio' ? 'stdio' : 'http')} data-testid="mcp-transport">
          <option value="http">{t('settings.mcp.transport.http')}</option>
          <option value="stdio">{t('settings.mcp.transport.stdio')}</option>
        </select>
      </Field>
      {draft.transport === 'stdio' ? (
        <Field label={t('settings.mcp.command')} help={t('settings.mcp.commandHelp')}>
          <textarea
            className="min-h-16 w-96 rounded-md border border-control-line bg-canvas px-2 py-1.5 font-mono text-sm"
            aria-label={t('settings.mcp.command')}
            spellCheck={false}
            value={draft.command}
            onChange={(e) => set('command', e.target.value)}
            placeholder={'npx\n-y\n@example/mcp-server'}
            data-testid="mcp-command"
          />
        </Field>
      ) : (
        <>
          <Field label={t('settings.mcp.url')} help={t('settings.mcp.urlHelp')}>
            <Input type="url" className="w-96" aria-label={t('settings.mcp.url')} value={draft.url} onChange={(e) => set('url', e.target.value)} placeholder="https://mcp.example.com/mcp" data-testid="mcp-url" />
          </Field>
          <Field label={t('settings.mcp.auth')}>
            <select aria-label={t('settings.mcp.auth')} className={selectClass} value={draft.auth} onChange={(e) => set('auth', e.target.value as McpAuth)} data-testid="mcp-auth">
              <option value="none">{t('settings.mcp.auth.none')}</option>
              <option value="key">{t('settings.mcp.auth.key')}</option>
              <option value="oauth">{t('settings.mcp.auth.oauth')}</option>
            </select>
          </Field>
          {draft.auth === 'key' && (
            <Field label={t('settings.mcp.key')} help={knownKey ? t('settings.mcp.keyKnown') : t('settings.mcp.keyNew')}>
              <div className="flex flex-wrap items-center gap-2">
                <Input className="w-40" list="mcp-key-names" aria-label={t('settings.mcp.key')} value={draft.key} onChange={(e) => set('key', e.target.value.toLowerCase())} placeholder="tracker" data-testid="mcp-key" />
                <datalist id="mcp-key-names">
                  {keys.map((k) => (
                    <option key={k.name} value={k.name} />
                  ))}
                </datalist>
                <Input type="password" autoComplete="off" className="w-64" aria-label={t('settings.keys.value')} value={draft.secret} onChange={(e) => set('secret', e.target.value)} placeholder={knownKey ? t('settings.keys.keep') : t('settings.keys.value')} data-testid="mcp-secret" />
              </div>
            </Field>
          )}
          {draft.auth === 'oauth' && (
            <Field label={t('settings.mcp.clientId')} help={t('settings.mcp.clientIdHelp')}>
              <Input className="w-72" aria-label={t('settings.mcp.clientId')} value={draft.clientId} onChange={(e) => set('clientId', e.target.value)} data-testid="mcp-client-id" />
            </Field>
          )}
        </>
      )}
      <Field label={t('settings.mcp.timeout')}>
        <Input type="number" min={1} max={600} className="w-24" aria-label={t('settings.mcp.timeout')} value={draft.timeout} onChange={(e) => set('timeout', e.target.value)} placeholder="60" data-testid="mcp-timeout" />
      </Field>
      <Field label={t('settings.mcp.trust')} help={t('settings.mcp.trustHelp')}>
        <label className="inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.trust} onChange={(e) => set('trust', e.target.checked)} data-testid="mcp-trust" />
          {t('settings.mcp.trustLabel')}
        </label>
      </Field>
      <Problem text={invalid ?? errorText(save.error)} testid="mcp-error" />
      <div className="flex gap-2 px-4 py-3">
        <Button type="submit" size="sm" variant="primary" disabled={save.isPending || !draft.name.trim()} data-testid="mcp-save">
          {t('action.save')}
        </Button>
        <Button type="button" size="sm" onClick={onDone}>
          {t('action.cancel')}
        </Button>
      </div>
    </form>
  );
}

function ToolEffects({ server }: { server: McpServerSummary }): React.JSX.Element | null {
  const initial = useMemo(() => Object.fromEntries(server.tools.map((tool) => [tool.tool, (EffectSchema.safeParse(tool.effect).data ?? 'external') as Effect])), [server.tools]);
  const [effects, setEffects] = useState<Record<string, Effect>>(initial);
  useEffect(() => setEffects(initial), [initial]);
  const save = useSetEffects();
  if (server.tools.length === 0) return null;
  const changed = server.tools.some((tool) => effects[tool.tool] !== initial[tool.tool]);
  return (
    <div className="border-t border-line px-4 py-3" data-testid="mcp-tools">
      <p className="mb-2 text-sm text-fg-muted">{t('settings.mcp.toolsHelp')}</p>
      <ul className="flex flex-col gap-2">
        {server.tools.map((tool) => (
          <li key={tool.tool} className="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="mcp-tool" data-tool={tool.tool}>
            <code className="text-sm font-medium">{tool.tool}</code>
            <span className="min-w-0 flex-1 truncate text-sm text-fg-muted" title={tool.description}>
              {tool.description}
            </span>
            <EffectBadge effect={effects[tool.tool] ?? 'external'} />
            <select
              aria-label={t('settings.mcp.effectOf', { tool: tool.tool })}
              className={selectClass}
              value={effects[tool.tool] ?? 'external'}
              onChange={(e) => setEffects((all) => ({ ...all, [tool.tool]: EffectSchema.parse(e.target.value) }))}
              data-testid="mcp-tool-effect"
            >
              {EffectSchema.options.map((effect) => (
                <option key={effect} value={effect}>
                  {t(`effect.${effect}`)}
                </option>
              ))}
            </select>
          </li>
        ))}
      </ul>
      <Problem text={errorText(save.error)} testid="mcp-effects-error" />
      <div className="mt-2 flex gap-2">
        <Button size="sm" variant="primary" disabled={!changed || save.isPending} onClick={() => save.mutate({ name: server.name, effects })} data-testid="mcp-effects-save">
          {t('settings.mcp.saveEffects')}
        </Button>
        {changed && (
          <Button size="sm" onClick={() => setEffects(initial)}>
            {t('action.cancel')}
          </Button>
        )}
      </div>
    </div>
  );
}

function ServerItem({ server, busy, onEdit }: { server: McpServerSummary; busy: string | null; onEdit(): void }): React.JSX.Element {
  const check = useCheckServer();
  const sync = useSyncServer();
  const remove = useRemoveServer();
  const signIn = useMcpSignIn();
  const cancel = useMcpCancelSignIn();
  const signOut = useMcpSignOut();
  const signing = signIn.isPending || busy === server.name;
  const result = check.data;
  const error = errorText(check.error) ?? errorText(sync.error) ?? errorText(remove.error) ?? errorText(signIn.error) ?? errorText(signOut.error);
  return (
    <li className="border-t border-line first:border-t-0" data-testid="mcp-server" data-name={server.name} data-remote={server.remote} data-synced={server.synced !== null}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {server.name}
            {server.remote ? <Badge tone="info">{t('settings.mcp.remote')}</Badge> : <Badge tone="neutral">{t('settings.mcp.local')}</Badge>}
            {server.catalog && <Badge tone="neutral">{t('settings.mcp.fromList')}</Badge>}
            {server.auth === 'oauth' &&
              (server.signedIn ? (
                <Badge tone="success" data-testid="mcp-signed-in">
                  <CircleCheck aria-hidden="true" />
                  {t('settings.mcp.signedIn')}
                </Badge>
              ) : (
                <Badge tone="warning" data-testid="mcp-not-signed-in">
                  {t('settings.mcp.notSignedIn')}
                </Badge>
              ))}
            {server.auth === 'key' && <Badge tone="neutral">{t('settings.mcp.withKey', { key: server.key ?? '' })}</Badge>}
            {server.installed === false && <Badge tone="warning">{t('settings.mcp.notInstalled')}</Badge>}
          </p>
          <p className="truncate font-mono text-sm text-fg-muted" title={server.where}>
            {server.where}
          </p>
          <p className="text-sm text-fg-muted" data-testid="mcp-synced">
            {server.synced ? t('settings.mcp.synced', { when: dateTime(server.synced), count: server.tools.length }) : t('settings.mcp.notSynced')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {server.auth === 'oauth' &&
            (signing ? (
              <Button size="sm" onClick={() => cancel.mutate()} data-testid="mcp-cancel-sign-in">
                <X aria-hidden="true" />
                {t('settings.mcp.cancelSignIn')}
              </Button>
            ) : server.signedIn && !server.needsSignIn ? (
              <Button size="sm" variant="ghost" onClick={() => signOut.mutate(server.name)} data-testid="mcp-sign-out">
                <LogOut aria-hidden="true" />
                {t('settings.mcp.signOut')}
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => signIn.mutate(server.name)} data-testid="mcp-sign-in">
                <LogIn aria-hidden="true" />
                {t('settings.mcp.signIn')}
              </Button>
            ))}
          <Button size="sm" onClick={() => check.mutate(server.name)} disabled={check.isPending} data-testid="mcp-check">
            <Search aria-hidden="true" />
            {t('settings.mcp.check')}
          </Button>
          <Button size="sm" onClick={() => sync.mutate(server.name, { onSuccess: () => check.reset() })} disabled={sync.isPending} data-testid="mcp-sync">
            <RefreshCw aria-hidden="true" />
            {server.synced ? t('settings.mcp.syncAgain') : t('settings.mcp.sync')}
          </Button>
          <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t('settings.mcp.edit', { name: server.name })}>
            <Pencil aria-hidden="true" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => remove.mutate(server.name)} disabled={remove.isPending} aria-label={t('settings.mcp.remove', { name: server.name })} data-testid="mcp-remove">
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </div>
      {server.needsSignIn && (
        <p className="inline-flex items-start gap-1.5 px-4 pb-2 text-sm text-warning" data-testid="mcp-needs-sign-in">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.mcp.needsSignIn')}
        </p>
      )}
      {server.remote && (
        <p className="px-4 pb-2 text-sm text-fg-muted" data-testid="mcp-remote-note">
          {t('settings.mcp.remoteNote')}
        </p>
      )}
      {result && (
        <div className="border-t border-line px-4 py-3 text-sm" role="status" data-testid="mcp-check-result" data-drift={result.drift}>
          <p>
            {t('settings.mcp.speaks', { server: result.server.name || server.name, version: result.version, era: result.era === 'modern' ? t('settings.mcp.eraModern') : t('settings.mcp.eraLegacy') })}
          </p>
          <p className={result.drift ? 'text-warning' : 'text-fg-muted'}>
            {result.drift
              ? t('settings.mcp.drift', {
                  added: result.tools.filter((x) => x.status === 'new').length,
                  changed: result.tools.filter((x) => x.status === 'changed').length,
                  gone: result.tools.filter((x) => x.status === 'gone').length,
                })
              : t('settings.mcp.noDrift')}
          </p>
          {result.excluded.length > 0 && (
            <p className="text-warning" title={result.excluded.map((e) => `${e.tool}: ${e.reason}`).join('\n')} data-testid="mcp-excluded">
              {tn('settings.mcp.excluded', result.excluded.length)} {result.excluded.map((e) => e.tool).join(', ')}
            </p>
          )}
        </div>
      )}
      <Problem text={error} testid="mcp-server-error" />
      <ToolEffects server={server} />
    </li>
  );
}

function CatalogItem({ entry, onAdded }: { entry: CatalogEntry; onAdded(): void }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(entry.id);
  const [folder, setFolder] = useState('');
  const [secret, setSecret] = useState('');
  const add = useAddFromCatalog();
  const choose = useChooseMcpFolder();
  const mb = entry.sizeBytes ? (entry.sizeBytes / 1e6).toFixed(1) : null;
  const ready = SERVER_NAME.test(name) && (!entry.asksFolder || !!folder) && (entry.auth !== 'key' || !!secret.trim());
  return (
    <li className="border-t border-line px-4 py-3 first:border-t-0" data-testid="catalog-entry" data-id={entry.id} data-kind={entry.kind}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 font-medium">
            {entry.name}
            <span className="text-sm font-normal text-fg-muted">{entry.publisher}</span>
            {entry.kind === 'remote' ? <Badge tone="info">{t('settings.mcp.remote')}</Badge> : <Badge tone="neutral">{t('settings.mcp.local')}</Badge>}
          </p>
          <p className="text-sm">{entry.description}</p>
          <p className="text-sm text-fg-muted">
            {entry.kind === 'remote'
              ? t(`settings.mcp.catalog.auth.${entry.auth}`)
              : t('settings.mcp.catalog.local', { package: `${entry.package}@${entry.version}`, licence: entry.licence ?? '', size: mb ?? '?' })}
          </p>
          <p className="truncate font-mono text-xs text-fg-subtle select-all">{entry.docs ?? entry.source ?? entry.url}</p>
        </div>
        {entry.added ? (
          <Badge tone="success">{t('settings.mcp.catalog.added', { name: entry.added })}</Badge>
        ) : (
          !open && (
            <Button size="sm" onClick={() => setOpen(true)} data-testid="catalog-add">
              <Plus aria-hidden="true" />
              {t('settings.mcp.catalog.add')}
            </Button>
          )
        )}
      </div>
      {open && !entry.added && (
        <form
          className="mt-3 flex flex-col gap-2 rounded-md border border-line p-3"
          data-testid="catalog-form"
          onSubmit={(event) => {
            event.preventDefault();
            add.mutate({ id: entry.id, name, ...(folder ? { folder } : {}), ...(secret.trim() ? { secret: secret.trim() } : {}) }, { onSuccess: onAdded });
          }}
        >
          <label className="flex flex-wrap items-center gap-2 text-sm">
            <span className="w-24">{t('settings.mcp.name')}</span>
            <Input className="w-48" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} aria-label={t('settings.mcp.name')} data-testid="catalog-name" />
          </label>
          {entry.asksFolder && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="w-24">{t('settings.mcp.catalog.folder')}</span>
              <code className="min-w-0 flex-1 truncate" data-testid="catalog-folder">
                {folder || t('settings.mcp.catalog.noFolder')}
              </code>
              <Button type="button" size="sm" onClick={() => choose.mutate(undefined, { onSuccess: (path) => path && setFolder(path) })}>
                {t('settings.mcp.catalog.chooseFolder')}
              </Button>
            </div>
          )}
          {entry.auth === 'key' && (
            <label className="flex flex-col gap-1 text-sm">
              <span className="flex flex-wrap items-center gap-2">
                <span className="w-24">{t('settings.keys.value')}</span>
                <Input type="password" autoComplete="off" className="w-72" value={secret} onChange={(e) => setSecret(e.target.value)} aria-label={t('settings.keys.value')} data-testid="catalog-secret" />
              </span>
              {entry.keyHelp && <span className="text-fg-muted">{entry.keyHelp}</span>}
            </label>
          )}
          <p className="text-sm text-fg-muted">
            {entry.kind === 'local' ? t('settings.mcp.catalog.installNote', { size: mb ?? '?' }) : entry.auth === 'oauth' ? t('settings.mcp.catalog.oauthNote') : t('settings.mcp.catalog.remoteNote')}
          </p>
          <Problem text={errorText(add.error) ?? errorText(choose.error)} testid="catalog-error" />
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={!ready || add.isPending} data-testid="catalog-confirm">
              {entry.kind === 'local' ? <Download aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {add.isPending && entry.kind === 'local' ? t('settings.mcp.catalog.installing') : entry.kind === 'local' ? t('settings.mcp.catalog.install') : t('settings.mcp.catalog.add')}
            </Button>
            <Button type="button" size="sm" onClick={() => setOpen(false)} disabled={add.isPending}>
              {t('action.cancel')}
            </Button>
          </div>
        </form>
      )}
    </li>
  );
}

function CatalogDialog({ open, entries, onClose }: { open: boolean; entries: CatalogEntry[]; onClose(): void }): React.JSX.Element {
  return (
    <Modal open={open} onClose={onClose} labelledBy="catalog-title" className="w-[min(760px,calc(100vw-48px))]">
      <div className="flex max-h-[80vh] flex-col" data-testid="catalog-dialog">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 id="catalog-title" className="text-md font-semibold">
            {t('settings.mcp.catalog.title')}
          </h2>
          <Button variant="ghost" size="icon" aria-label={t('action.close')} onClick={onClose}>
            <X aria-hidden="true" />
          </Button>
        </div>
        <p className="border-b border-line px-4 py-2 text-sm text-fg-muted">{t('settings.mcp.catalog.intro')}</p>
        <ul className="min-h-0 flex-1 overflow-auto">
          {entries.map((entry) => (
            <CatalogItem key={entry.id} entry={entry} onAdded={onClose} />
          ))}
        </ul>
      </div>
    </Modal>
  );
}

export function McpServers(): React.JSX.Element {
  const info = useIntegrationsInfo();
  const ready = useEngineReady();
  const [editing, setEditing] = useState<McpServerSummary | 'new' | null>(null);
  const [catalog, setCatalog] = useState(false);
  const data = info.data;
  return (
    <Card aria-labelledby="settings-mcp" id="mcp-card" data-testid="settings-mcp">
      <CardHeader
        id="settings-mcp"
        title={t('settings.mcp')}
        actions={
          <div className="flex gap-2">
            <Button size="sm" onClick={() => setCatalog(true)} disabled={!ready} data-testid="mcp-catalog">
              <ListPlus aria-hidden="true" />
              {t('settings.mcp.fromCatalog')}
            </Button>
            <Button size="sm" onClick={() => setEditing('new')} disabled={!ready || editing !== null} data-testid="mcp-add">
              <Plus aria-hidden="true" />
              {t('settings.mcp.addOwn')}
            </Button>
          </div>
        }
      />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.mcp.intro')}</p>
      {data?.problem && <Problem text={data.problem} testid="mcp-problem" />}
      {data && data.servers.length === 0 && editing === null && (
        <p className="px-4 py-3 text-sm text-fg-muted" data-testid="mcp-empty">
          {t('settings.mcp.none')}
        </p>
      )}
      <ul className="flex flex-col">
        {data?.servers.map((server) => (
          <ServerItem key={server.name} server={server} busy={data.busy} onEdit={() => setEditing(server)} />
        ))}
      </ul>
      {editing !== null && <ServerForm current={editing === 'new' ? null : editing} keys={data?.keys ?? []} onDone={() => setEditing(null)} />}
      <CatalogDialog open={catalog} entries={data?.catalog ?? []} onClose={() => setCatalog(false)} />
    </Card>
  );
}

