// Settings → Connectors (docs/decisions/0026-m17-connectors.md): the person's accounts at online services, which tasks
// use through the services' APIs once a service is on the task's plan. Secrets and sign-ins stay in the main
// process; this side only learns whether each is saved.
import { CircleCheck, Copy, ExternalLink, LogIn, Pencil, PlugZap, Plus, Search, Trash2, TriangleAlert, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { t, tDynamic, tn } from '../i18n';
import { useEngineReady } from '../lib/engine';
import {
  useConnectorCancelSignIn,
  useConnectorSignIn,
  useConnectorsInfo,
  useOpenConnectorPage,
  useRemoveConnector,
  useSaveConnector,
  useTestConnector,
} from '../lib/connectors';
import { ACCOUNT_NAME, AEL_APPS, FROM_SIGN_IN, type ConnectorAccount, type ConnectorField, type ConnectorService, type ConnectorTest } from '../../../shared/connectors';

function Problem({ text, testid }: { text: string | null; testid: string }): React.JSX.Element | null {
  if (!text) return null;
  return (
    <p role="alert" className="px-4 py-2 text-sm text-danger" data-testid={testid}>
      {text}
    </p>
  );
}

/** A free account name for a service: github, then github-2, github-3… */
function freeName(service: string, taken: string[]): string {
  const base = service.replace(/_/g, '-').slice(0, 28);
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i += 1) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
}

function domainTitle(domain: string): string {
  return tDynamic(`settings.connectors.domain.${domain}`, domain);
}

// ---------------------------------------------------------------- choosing a service

function ServicePicker({ services, onPick, onCancel }: { services: ConnectorService[]; onPick(service: ConnectorService): void; onCancel(): void }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = services.filter((s) => !q || `${s.title} ${s.summary} ${s.domain} ${domainTitle(s.domain)}`.toLowerCase().includes(q));
    const byDomain = new Map<string, ConnectorService[]>();
    for (const s of shown) byDomain.set(s.domain, [...(byDomain.get(s.domain) ?? []), s]);
    return [...byDomain.entries()].sort(([a], [b]) => domainTitle(a).localeCompare(domainTitle(b)));
  }, [services, query]);
  return (
    <section className="border-t border-line" aria-label={t('settings.connectors.pick')} data-testid="connector-picker">
      <div className="flex flex-wrap items-center gap-2 px-4 pt-3">
        <h3 className="mr-auto font-semibold">{t('settings.connectors.pick')}</h3>
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 size-4 -translate-y-1/2 text-fg-subtle" />
          <Input
            className="w-64 pl-7"
            aria-label={t('settings.connectors.search')}
            placeholder={t('settings.connectors.search')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            data-autofocus
            data-testid="connector-search"
          />
        </div>
        <Button size="sm" variant="ghost" onClick={onCancel} aria-label={t('action.cancel')}>
          <X aria-hidden="true" />
        </Button>
      </div>
      {groups.length === 0 && <p className="px-4 py-3 text-sm text-fg-muted">{t('settings.connectors.noMatch')}</p>}
      <div className="flex flex-col gap-3 px-4 py-3">
        {groups.map(([domain, list]) => (
          <div key={domain} data-testid="connector-domain" data-domain={domain}>
            <h4 className="pb-1 text-xs font-semibold uppercase tracking-wide text-fg-subtle">{domainTitle(domain)}</h4>
            <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {list.map((s) => (
                <li key={s.service}>
                  <button
                    type="button"
                    className="flex w-full flex-col items-start gap-0.5 rounded-md border border-line px-3 py-2 text-left hover:bg-hover focus-visible:outline-1 focus-visible:outline-focus"
                    onClick={() => onPick(s)}
                    data-testid="connector-service"
                    data-service={s.service}
                  >
                    <span className="font-medium">{s.title}</span>
                    <span className="text-sm text-fg-muted">{s.summary}</span>
                    <span className="text-xs text-fg-subtle">{tn('settings.connectors.operations', s.operations)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- an account's form

function FieldInput({ field, value, saved, onChange }: { field: ConnectorField; value: string; saved: boolean; onChange(value: string): void }): React.JSX.Element {
  if (field.choices?.length) {
    return (
      <select aria-label={field.label} className={selectClass} value={value} onChange={(e) => onChange(e.target.value)} data-testid="connector-field" data-field={field.name}>
        {!value && <option value="">{t('settings.connectors.choose')}</option>}
        {field.choices.map(([v, label]) => (
          <option key={v} value={v}>
            {label}
          </option>
        ))}
      </select>
    );
  }
  return (
    <Input
      type={field.secret ? 'password' : 'text'}
      autoComplete="off"
      spellCheck={false}
      className="w-96 max-w-full font-mono"
      aria-label={field.label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={field.secret && saved ? t('settings.keys.keep') : (field.example ?? field.default ?? '')}
      data-testid="connector-field"
      data-field={field.name}
    />
  );
}

function AccountForm({
  service,
  current,
  taken,
  redirect,
  onDone,
}: {
  service: ConnectorService;
  current: ConnectorAccount | null;
  taken: string[];
  redirect: string;
  onDone(): void;
}): React.JSX.Element {
  const [name, setName] = useState(current?.name ?? freeName(service.service, taken));
  const [label, setLabel] = useState(current && current.label !== current.name ? current.label : '');
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...(current?.settings ?? {}) }));
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const save = useSaveConnector();
  const open = useOpenConnectorPage();
  const oauth = service.oauth;
  const ownApp = oauth && !AEL_APPS[service.service];
  const shownFields = service.fields.filter((f) => !FROM_SIGN_IN[service.service]?.includes(f.name));
  const submit = (): void => {
    setInvalid(null);
    if (!ACCOUNT_NAME.test(name)) {
      setInvalid(t('settings.connectors.nameInvalid'));
      return;
    }
    const settings: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const f of shownFields) {
      const v = (values[f.name] ?? '').trim();
      if (!v) continue;
      if (f.secret) secrets[f.name] = v;
      else settings[f.name] = v;
    }
    const client = ownApp && clientId.trim() ? { clientId: clientId.trim(), ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}) } : undefined;
    save.mutate({ name, service: service.service, ...(label.trim() ? { label: label.trim() } : {}), settings, secrets, ...(client ? { client } : {}) }, { onSuccess: onDone });
  };
  const title = current ? t('settings.connectors.edit', { name: current.name }) : t('settings.connectors.add', { service: service.title });
  return (
    <form
      className="border-t border-line"
      aria-label={title}
      data-testid="connector-form"
      data-service={service.service}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="flex flex-wrap items-center gap-2 px-4 pt-3">
        <h3 className="mr-auto font-semibold">{title}</h3>
        <Button type="button" size="sm" variant="ghost" onClick={() => open.mutate({ service: service.service, page: 'docs' })} data-testid="connector-docs">
          <ExternalLink aria-hidden="true" />
          {t('settings.connectors.docs')}
        </Button>
      </div>
      <p className="px-4 pt-1 text-sm text-fg-muted">{service.summary}</p>
      <Row label={t('settings.connectors.name')}>
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap gap-2">
            <Input className="w-48 font-mono" aria-label={t('settings.connectors.name')} value={name} disabled={!!current} onChange={(e) => setName(e.target.value.toLowerCase())} data-testid="connector-name" />
            <Input className="w-56" aria-label={t('settings.connectors.label')} value={label} onChange={(e) => setLabel(e.target.value)} placeholder={t('settings.connectors.label')} data-testid="connector-label" />
          </div>
          {!current && <p className="text-sm text-fg-muted">{t('settings.connectors.nameHelp')}</p>}
        </div>
      </Row>
      {shownFields.map((f) => (
        <Row key={f.name} label={f.label}>
          <div className="flex flex-col gap-1.5">
            <FieldInput field={f} value={values[f.name] ?? ''} saved={!!current?.secrets[f.name]} onChange={(v) => setValues((old) => ({ ...old, [f.name]: v }))} />
            {f.help && <p className="text-sm text-fg-muted">{f.help}</p>}
          </div>
        </Row>
      ))}
      {ownApp && (
        <section className="flex flex-col gap-2 border-t border-line px-4 py-3" aria-label={t('settings.connectors.app')} data-testid="connector-app">
          <h4 className="font-semibold">{t('settings.connectors.app')}</h4>
          <p className="text-sm text-fg-muted">{t('settings.connectors.appHelp', { service: service.title })}</p>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-fg-muted">{t('settings.connectors.redirect')}</span>
            <code className="rounded bg-hover px-1.5 py-0.5" data-testid="connector-redirect">
              {redirect}
            </code>
            <Button type="button" size="sm" variant="ghost" onClick={() => void window.ael.app.copy(redirect).then(() => setCopied(true))} aria-label={t('settings.connectors.copyRedirect')}>
              <Copy aria-hidden="true" />
              {copied ? t('settings.connectors.copied') : t('action.copy')}
            </Button>
            {oauth.register && (
              <Button type="button" size="sm" variant="ghost" onClick={() => open.mutate({ service: service.service, page: 'register' })} data-testid="connector-register">
                <ExternalLink aria-hidden="true" />
                {t('settings.connectors.register')}
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Input
              className="w-80 font-mono"
              autoComplete="off"
              spellCheck={false}
              aria-label={t('settings.connectors.clientId')}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={current?.client ? t('settings.keys.keep') : t('settings.connectors.clientId')}
              data-testid="connector-client-id"
            />
            {oauth.client_secret && (
              <Input
                type="password"
                className="w-72"
                autoComplete="off"
                aria-label={t('settings.connectors.clientSecret')}
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={current?.client ? t('settings.keys.keep') : t('settings.connectors.clientSecret')}
                data-testid="connector-client-secret"
              />
            )}
          </div>
        </section>
      )}
      <Problem text={invalid ?? errorText(save.error) ?? errorText(open.error)} testid="connector-error" />
      <div className="flex gap-2 px-4 py-3">
        <Button type="submit" size="sm" variant="primary" disabled={save.isPending} data-testid="connector-save">
          {t('action.save')}
        </Button>
        <Button type="button" size="sm" onClick={onDone}>
          {t('action.cancel')}
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- the card

function TestResult({ result }: { result: ConnectorTest }): React.JSX.Element {
  return result.ok ? (
    <p className="inline-flex items-center gap-1.5 text-sm text-success" data-testid="connector-test-result" data-ok="true">
      <CircleCheck aria-hidden="true" className="size-4" />
      {t('settings.connectors.testOk')}
    </p>
  ) : (
    <p className="inline-flex items-start gap-1.5 text-sm text-danger" data-testid="connector-test-result" data-ok="false">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      {result.error?.message ?? t('settings.connectors.testFailed')}
    </p>
  );
}

function AccountRow({
  account,
  service,
  signingIn,
  busy,
  onEdit,
}: {
  account: ConnectorAccount;
  service: ConnectorService | undefined;
  signingIn: string | null;
  busy: boolean;
  onEdit(): void;
}): React.JSX.Element {
  const remove = useRemoveConnector();
  const test = useTestConnector();
  const signIn = useConnectorSignIn();
  const cancel = useConnectorCancelSignIn();
  const [result, setResult] = useState<ConnectorTest | null>(null);
  const needsSignIn = account.oauth && !account.signedIn;
  const missing = account.missing.map((m) => service?.fields.find((f) => f.name === m)?.label ?? m);
  const waiting = signingIn === account.name;
  const ready = !needsSignIn && missing.length === 0;
  return (
    <li className="flex flex-col gap-2 border-t border-line px-4 py-3 first:border-t-0" data-testid="connector-row" data-name={account.name} data-service={account.service} data-ready={ready}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <PlugZap aria-hidden="true" className="size-4 text-fg-muted" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            {service?.title ?? account.service}
            {account.label !== account.name && <> · {account.label}</>}
          </p>
          <p className="truncate text-sm text-fg-muted">
            <code>{account.name}</code>
            {service && <> · {domainTitle(service.domain)}</>}
            {!account.granted && <> · {t('settings.connectors.notGranted')}</>}
          </p>
        </div>
        {waiting ? (
          <Badge tone="info">{t('settings.connectors.waiting')}</Badge>
        ) : needsSignIn ? (
          <Badge tone="warning">{t('settings.connectors.notSignedIn')}</Badge>
        ) : missing.length ? (
          <Badge tone="warning">{t('settings.connectors.missing', { fields: missing.join(', ') })}</Badge>
        ) : (
          <Badge tone="success">
            <CircleCheck aria-hidden="true" />
            {t('settings.connectors.ready')}
          </Badge>
        )}
        {account.oauth &&
          (waiting ? (
            <Button size="sm" onClick={() => cancel.mutate()} data-testid="connector-cancel-sign-in">
              {t('action.cancel')}
            </Button>
          ) : (
            <Button size="sm" variant={needsSignIn ? 'primary' : 'secondary'} onClick={() => signIn.mutate(account.name)} disabled={busy || signIn.isPending || !account.client} data-testid="connector-sign-in">
              <LogIn aria-hidden="true" />
              {needsSignIn ? t('settings.connectors.signIn') : t('settings.connectors.signInAgain')}
            </Button>
          ))}
        <Button
          size="sm"
          onClick={() => {
            setResult(null);
            test.mutate(account.name, { onSuccess: setResult });
          }}
          disabled={!ready || test.isPending || service?.check == null}
          data-testid="connector-test"
        >
          {test.isPending ? t('settings.connectors.testing') : t('settings.connectors.test')}
        </Button>
        <Button size="sm" variant="ghost" onClick={onEdit} disabled={busy} aria-label={t('settings.connectors.edit', { name: account.name })} data-testid="connector-edit">
          <Pencil aria-hidden="true" />
        </Button>
        <Button size="sm" variant="ghost" onClick={() => remove.mutate(account.name)} disabled={busy || remove.isPending} aria-label={t('settings.connectors.remove', { name: account.name })} data-testid="connector-remove">
          <Trash2 aria-hidden="true" />
        </Button>
      </div>
      {result && <TestResult result={result} />}
      <Problem text={errorText(test.error) ?? errorText(signIn.error) ?? errorText(remove.error)} testid="connector-row-error" />
    </li>
  );
}

type Editing = { kind: 'pick' } | { kind: 'new'; service: ConnectorService } | { kind: 'edit'; account: ConnectorAccount; service: ConnectorService } | null;

export function Connectors(): React.JSX.Element {
  const info = useConnectorsInfo();
  const ready = useEngineReady();
  const [editing, setEditing] = useState<Editing>(null);
  const data = info.data;
  const services = data?.services ?? [];
  const byName = new Map(services.map((s) => [s.service, s]));
  const total = services.reduce((n, s) => n + s.operations, 0);
  return (
    <Card aria-labelledby="settings-connectors" id="connectors-card" data-testid="settings-connectors">
      <CardHeader
        id="settings-connectors"
        title={t('settings.connectors')}
        actions={
          <Button size="sm" onClick={() => setEditing({ kind: 'pick' })} disabled={!ready || !services.length || editing !== null} data-testid="connector-add">
            <Plus aria-hidden="true" />
            {t('settings.connectors.addAccount')}
          </Button>
        }
      />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.connectors.intro', { services: services.length, operations: total })}</p>
      {data?.problem && <Problem text={data.problem} testid="connectors-problem" />}
      {data && data.accounts.length === 0 && editing === null && !data.problem && (
        <p className="px-4 py-3 text-sm text-fg-muted" data-testid="connectors-empty">
          {t('settings.connectors.none')}
        </p>
      )}
      <ul className="flex flex-col">
        {data?.accounts.map((account) => (
          <AccountRow
            key={account.name}
            account={account}
            service={byName.get(account.service)}
            signingIn={data.signingIn}
            busy={editing !== null}
            onEdit={() => {
              const service = byName.get(account.service);
              if (service) setEditing({ kind: 'edit', account, service });
            }}
          />
        ))}
      </ul>
      {editing?.kind === 'pick' && <ServicePicker services={services} onPick={(service) => setEditing({ kind: 'new', service })} onCancel={() => setEditing(null)} />}
      {(editing?.kind === 'new' || editing?.kind === 'edit') && data && (
        <AccountForm
          key={editing.kind === 'edit' ? editing.account.name : editing.service.service}
          service={editing.service}
          current={editing.kind === 'edit' ? editing.account : null}
          taken={data.accounts.map((a) => a.name)}
          redirect={data.redirect}
          onDone={() => setEditing(null)}
        />
      )}
      {data && !data.keysProtected && (
        <p className="inline-flex items-start gap-1.5 px-4 py-3 text-sm text-warning" data-testid="connectors-unprotected">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.connectors.unprotected')}
        </p>
      )}
    </Card>
  );
}
