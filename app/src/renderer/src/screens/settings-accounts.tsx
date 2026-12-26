// Settings → Accounts and Settings → Email (docs/decisions/0013-personal-data.md): the person's own
// mail, calendar, contacts and notes accounts, the grants workflows get on them, and the limits on
// sending. Passwords and sign-ins stay in the main process; this side only learns whether one is saved.
import { CircleCheck, FolderOpen, LogIn, LogOut, Pencil, Plus, Trash2, TriangleAlert, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { errorText, Row, selectClass } from '../components/settings-parts';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardHeader } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { t, type MessageKey } from '../i18n';
import {
  useAccountsInfo,
  useCancelSignIn,
  useChooseFolder,
  useMailSettings,
  useRemoveAccount,
  useSaveAccount,
  useSignIn,
  useSignOut,
  useUnsuppress,
} from '../lib/accounts';
import { useEngineReady } from '../lib/engine';
import { dateTime } from '../lib/format';
import {
  AccountKindSchema,
  AccountSaveSchema,
  KIND_LABELS,
  KIND_SERVICES,
  SERVICE_GRANTS,
  type AccountKind,
  type AccountSummary,
  type FolderChoice,
  type Grant,
  type Service,
} from '../../../shared/accounts';

/** What a new account may do until the person ticks more: read, never change or send. */
const READ_GRANTS: Grant[] = ['mail.read', 'calendar.read', 'contacts.read', 'notes.read'];
const LOCAL_PATHS = ['calendar', 'contacts', 'notes'] as const satisfies readonly FolderChoice[];

interface Draft {
  kind: AccountKind;
  name: string;
  address: string;
  displayName: string;
  username: string;
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
  password: string;
  url: string;
  calendar: string;
  contacts: string;
  notes: string;
  services: Service[];
  clientId: string;
  clientSecret: string;
  grants: Grant[];
}

function draftFrom(account: AccountSummary | null): Draft {
  const s = (key: string): string => {
    const value = account?.settings[key];
    return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  };
  return {
    kind: account?.kind ?? 'imap',
    name: account?.name ?? '',
    address: account?.address ?? '',
    displayName: s('display_name'),
    username: s('username'),
    imapHost: s('imap_host'),
    imapPort: s('imap_port'),
    smtpHost: s('smtp_host'),
    smtpPort: s('smtp_port'),
    password: '',
    url: s('url'),
    calendar: s('calendar'),
    contacts: s('contacts'),
    notes: s('notes'),
    services: account ? account.services : ['mail', 'calendar', 'contacts'],
    clientId: account?.clientId ?? '',
    clientSecret: '',
    grants: account ? account.grants : READ_GRANTS,
  };
}

/** The services the account in the form would have. */
export function draftServices(draft: Draft): Service[] {
  if (draft.kind === 'google' || draft.kind === 'microsoft') return draft.services.filter((s) => KIND_SERVICES[draft.kind].includes(s));
  if (draft.kind === 'local') return LOCAL_PATHS.filter((s) => draft[s].trim() !== '');
  return KIND_SERVICES[draft.kind];
}

const opt = (value: string): string | undefined => value.trim() || undefined;
const num = (value: string): number | undefined => (value.trim() ? Number(value) : undefined);

/** What the form sends, before the schema checks it. */
function toSave(draft: Draft): unknown {
  const offered = draftServices(draft).flatMap((s) => SERVICE_GRANTS[s]);
  const base = { kind: draft.kind, name: draft.name.trim(), grants: draft.grants.filter((g) => offered.includes(g)) };
  const password = draft.password ? draft.password : undefined;
  switch (draft.kind) {
    case 'imap':
      return {
        ...base,
        address: draft.address.trim(),
        displayName: opt(draft.displayName),
        username: opt(draft.username),
        imapHost: draft.imapHost.trim(),
        imapPort: num(draft.imapPort),
        smtpHost: opt(draft.smtpHost),
        smtpPort: opt(draft.smtpHost) ? num(draft.smtpPort) : undefined,
        password,
      };
    case 'caldav':
    case 'carddav':
      return { ...base, url: draft.url.trim(), username: draft.username.trim(), password };
    case 'local':
      return { ...base, calendar: opt(draft.calendar), contacts: opt(draft.contacts), notes: opt(draft.notes) };
    case 'google':
      return { ...base, address: draft.address.trim(), services: draftServices(draft), clientId: draft.clientId.trim(), clientSecret: draft.clientSecret ? draft.clientSecret : undefined };
    case 'microsoft':
      return { ...base, address: draft.address.trim(), services: draftServices(draft), clientId: draft.clientId.trim() };
  }
}

const FIELD_LABELS: Record<string, MessageKey> = {
  name: 'settings.accounts.name',
  address: 'settings.accounts.address',
  displayName: 'settings.accounts.displayName',
  username: 'settings.accounts.username',
  imapHost: 'settings.accounts.imapHost',
  imapPort: 'settings.accounts.port',
  smtpHost: 'settings.accounts.smtpHost',
  smtpPort: 'settings.accounts.port',
  password: 'settings.accounts.password',
  url: 'settings.accounts.url',
  calendar: 'settings.accounts.calendarPath',
  contacts: 'settings.accounts.contactsPath',
  notes: 'settings.accounts.notesPath',
  services: 'settings.accounts.services',
  clientId: 'settings.accounts.clientId',
  clientSecret: 'settings.accounts.clientSecret',
};

function TextField({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  help,
  disabled,
  testid,
  className = 'w-72',
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  type?: string;
  placeholder?: string;
  help?: string;
  disabled?: boolean;
  testid: string;
  className?: string;
}): React.JSX.Element {
  return (
    <Row label={label}>
      <div className="flex flex-col gap-1.5">
        <Input
          type={type}
          spellCheck={false}
          autoComplete="off"
          className={className}
          aria-label={label}
          placeholder={placeholder}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testid}
        />
        {help && <p className="text-sm text-fg-muted">{help}</p>}
      </div>
    </Row>
  );
}

function HostField({
  label,
  host,
  port,
  defaultPort,
  onHost,
  onPort,
  testid,
}: {
  label: string;
  host: string;
  port: string;
  defaultPort: number;
  onHost(value: string): void;
  onPort(value: string): void;
  testid: string;
}): React.JSX.Element {
  return (
    <Row label={label}>
      <div className="flex flex-wrap items-center gap-2">
        <Input spellCheck={false} autoComplete="off" className="w-60" aria-label={label} value={host} onChange={(event) => onHost(event.target.value)} data-testid={`${testid}-host`} />
        <Input
          type="number"
          inputMode="numeric"
          min={1}
          max={65535}
          className="w-24"
          aria-label={`${label}: ${t('settings.accounts.port')}`}
          placeholder={String(defaultPort)}
          value={port}
          onChange={(event) => onPort(event.target.value)}
          data-testid={`${testid}-port`}
        />
      </div>
    </Row>
  );
}

function AccountForm({ account, onDone }: { account: AccountSummary | null; onDone(): void }): React.JSX.Element {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(account));
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useSaveAccount();
  const choose = useChooseFolder();
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft((d) => ({ ...d, [key]: value }));
  const editing = account !== null;
  const services = draftServices(draft);
  const offered = services.flatMap((s) => SERVICE_GRANTS[s]);
  const savedSecret = editing && (account.hasPassword || (account.kind === 'google' && account.clientId !== null));

  const submit = (): void => {
    setInvalid(null);
    if (services.length === 0) {
      setInvalid(t('settings.accounts.noServices'));
      return;
    }
    const parsed = AccountSaveSchema.safeParse(toSave(draft));
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? 'name');
      setInvalid(t('settings.accounts.invalid', { field: t(FIELD_LABELS[field] ?? 'settings.accounts.name') }));
      return;
    }
    save.mutate(parsed.data, { onSuccess: onDone });
  };

  const error = invalid ?? errorText(save.error) ?? errorText(choose.error);
  return (
    <form
      className="border-t border-line"
      aria-label={editing ? t('settings.accounts.editTitle', { name: account.name }) : t('settings.accounts.add')}
      data-testid="account-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h3 className="px-4 pt-3 font-semibold">{editing ? t('settings.accounts.editTitle', { name: account.name }) : t('settings.accounts.add')}</h3>
      <Row label={t('settings.accounts.kind')}>
        <select
          aria-label={t('settings.accounts.kind')}
          className={selectClass}
          value={draft.kind}
          disabled={editing}
          onChange={(event) => set('kind', AccountKindSchema.parse(event.target.value))}
          data-testid="account-kind"
        >
          {AccountKindSchema.options.map((kind) => (
            <option key={kind} value={kind}>
              {KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </Row>
      <TextField
        label={t('settings.accounts.name')}
        value={draft.name}
        onChange={(v) => set('name', v.toLowerCase())}
        placeholder="work"
        help={editing ? undefined : t('settings.accounts.nameHelp')}
        disabled={editing}
        testid="account-name"
        className="w-48"
      />

      {draft.kind === 'imap' && (
        <>
          <TextField label={t('settings.accounts.address')} type="email" value={draft.address} onChange={(v) => set('address', v)} placeholder="you@example.org" testid="account-address" />
          <TextField label={t('settings.accounts.displayName')} value={draft.displayName} onChange={(v) => set('displayName', v)} testid="account-display-name" />
          <TextField label={t('settings.accounts.username')} value={draft.username} onChange={(v) => set('username', v)} help={t('settings.accounts.usernameHelp')} testid="account-username" />
          <HostField label={t('settings.accounts.imapHost')} host={draft.imapHost} port={draft.imapPort} defaultPort={993} onHost={(v) => set('imapHost', v)} onPort={(v) => set('imapPort', v)} testid="account-imap" />
          <HostField label={t('settings.accounts.smtpHost')} host={draft.smtpHost} port={draft.smtpPort} defaultPort={465} onHost={(v) => set('smtpHost', v)} onPort={(v) => set('smtpPort', v)} testid="account-smtp" />
        </>
      )}

      {(draft.kind === 'caldav' || draft.kind === 'carddav') && (
        <>
          <TextField label={t('settings.accounts.url')} type="url" value={draft.url} onChange={(v) => set('url', v)} placeholder="https://dav.example.org/" help={t('settings.accounts.urlHelp')} testid="account-url" className="w-96" />
          <TextField label={t('settings.accounts.username')} value={draft.username} onChange={(v) => set('username', v)} testid="account-username" />
        </>
      )}

      {(draft.kind === 'imap' || draft.kind === 'caldav' || draft.kind === 'carddav') && (
        <TextField
          label={t('settings.accounts.password')}
          type="password"
          value={draft.password}
          onChange={(v) => set('password', v)}
          placeholder={savedSecret ? t('settings.accounts.passwordKeep') : ''}
          help={t('settings.accounts.passwordHelp')}
          testid="account-password"
        />
      )}

      {draft.kind === 'local' &&
        LOCAL_PATHS.map((what) => (
          <Row key={what} label={t(`settings.accounts.${what}Path`)}>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                spellCheck={false}
                className="w-96"
                aria-label={t(`settings.accounts.${what}Path`)}
                placeholder={t('settings.accounts.notChosen')}
                value={draft[what]}
                onChange={(event) => set(what, event.target.value)}
                data-testid={`account-${what}`}
              />
              <Button
                type="button"
                size="sm"
                disabled={choose.isPending}
                onClick={() => choose.mutate(what, { onSuccess: (path) => path && set(what, path) })}
                data-testid={`account-${what}-choose`}
              >
                <FolderOpen aria-hidden="true" />
                {t('settings.accounts.choose')}
              </Button>
            </div>
          </Row>
        ))}

      {(draft.kind === 'google' || draft.kind === 'microsoft') && (
        <>
          <TextField label={t('settings.accounts.address')} type="email" value={draft.address} onChange={(v) => set('address', v)} testid="account-address" />
          <Row label={t('settings.accounts.services')}>
            <div className="flex flex-wrap gap-4">
              {KIND_SERVICES[draft.kind].map((service) => (
                <label key={service} className="inline-flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={draft.services.includes(service)}
                    onChange={(event) => set('services', event.target.checked ? [...draft.services, service] : draft.services.filter((s) => s !== service))}
                    data-testid="account-service"
                    data-service={service}
                  />
                  {t(`settings.accounts.service.${service}`)}
                </label>
              ))}
            </div>
          </Row>
          <TextField
            label={t('settings.accounts.clientId')}
            value={draft.clientId}
            onChange={(v) => set('clientId', v)}
            help={t(draft.kind === 'google' ? 'settings.accounts.googleHelp' : 'settings.accounts.microsoftHelp')}
            testid="account-client-id"
            className="w-96"
          />
          {draft.kind === 'google' && (
            <TextField
              label={t('settings.accounts.clientSecret')}
              type="password"
              value={draft.clientSecret}
              onChange={(v) => set('clientSecret', v)}
              placeholder={savedSecret ? t('settings.accounts.passwordKeep') : ''}
              testid="account-client-secret"
            />
          )}
        </>
      )}

      <Row label={t('settings.accounts.grants')}>
        {offered.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('settings.accounts.grantsLater')}</p>
        ) : (
          <div className="flex flex-col gap-2.5">
            {offered.map((grant) => (
              <label key={grant} className="inline-flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={draft.grants.includes(grant)}
                  onChange={(event) => set('grants', event.target.checked ? [...draft.grants, grant] : draft.grants.filter((g) => g !== grant))}
                  data-testid="account-grant"
                  data-grant={grant}
                />
                {t(`settings.accounts.grant.${grant}`)}
              </label>
            ))}
          </div>
        )}
      </Row>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <Button type="submit" variant="primary" size="sm" disabled={save.isPending} data-testid="account-save">
          {t('settings.accounts.save')}
        </Button>
        <Button type="button" size="sm" onClick={onDone} data-testid="account-cancel">
          {t('settings.accounts.cancel')}
        </Button>
        {error && (
          <p role="alert" className="text-sm text-danger" data-testid="account-error">
            {error}
          </p>
        )}
      </div>
    </form>
  );
}

function AccountRow({ account, onEdit }: { account: AccountSummary; onEdit(): void }): React.JSX.Element {
  const remove = useRemoveAccount();
  const signIn = useSignIn();
  const signOut = useSignOut();
  const cancel = useCancelSignIn();
  const [confirming, setConfirming] = useState(false);
  const oauth = account.kind === 'google' || account.kind === 'microsoft';
  const needsPassword = account.kind === 'imap' || account.kind === 'caldav' || account.kind === 'carddav';
  const shown = account.address && account.address !== account.where ? `${account.address} · ${account.where}` : account.where;
  const error = errorText(remove.error) ?? errorText(signIn.error) ?? errorText(signOut.error);
  return (
    <li className="flex flex-col gap-2 border-b border-line px-4 py-3 last:border-0" data-testid="account" data-name={account.name} data-kind={account.kind}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{account.name}</span>
        <Badge>{KIND_LABELS[account.kind]}</Badge>
        <span className="min-w-0 truncate text-sm text-fg-muted" data-testid="account-where">
          {shown}
        </span>
      </div>
      {needsPassword && (
        <span className="inline-flex items-center gap-1.5 text-sm" data-testid="account-status" data-ok={account.hasPassword}>
          {account.hasPassword ? (
            <>
              <CircleCheck aria-hidden="true" className="size-4 text-success" />
              {t('settings.accounts.passwordSaved')}
            </>
          ) : (
            <>
              <TriangleAlert aria-hidden="true" className="size-4 text-warning" />
              {t('settings.accounts.noPassword')}
            </>
          )}
        </span>
      )}
      {oauth && (
        <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="account-status" data-ok={account.signedIn}>
          {signIn.isPending ? (
            <>
              <span className="text-fg-muted" data-testid="account-signing-in">
                {t('settings.accounts.signingIn')}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => cancel.mutate()} data-testid="account-sign-in-cancel">
                <X aria-hidden="true" />
                {t('settings.accounts.cancel')}
              </Button>
            </>
          ) : account.signedIn ? (
            <>
              <span className="inline-flex items-center gap-1.5">
                <CircleCheck aria-hidden="true" className="size-4 text-success" />
                {t('settings.accounts.signedIn')}
              </span>
              <Button type="button" size="sm" variant="ghost" disabled={signOut.isPending} onClick={() => signOut.mutate(account.name)} data-testid="account-sign-out">
                <LogOut aria-hidden="true" />
                {t('settings.accounts.signOut')}
              </Button>
            </>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5">
                <TriangleAlert aria-hidden="true" className="size-4 text-warning" />
                {t('settings.accounts.notSignedIn')}
              </span>
              <Button type="button" size="sm" disabled={!account.clientId} onClick={() => signIn.mutate(account.name)} data-testid="account-sign-in">
                <LogIn aria-hidden="true" />
                {t('settings.accounts.signIn')}
              </Button>
            </>
          )}
        </div>
      )}
      <p className={`text-sm ${account.grants.length ? 'text-fg-muted' : 'text-warning'}`} data-testid="account-grants">
        {account.grants.length ? `${t('settings.accounts.grants')}: ${account.grants.map((g) => t(`settings.accounts.grant.${g}`).toLowerCase()).join(', ')}` : t('settings.accounts.noGrants')}
      </p>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2 text-sm" role="group" aria-label={t('settings.accounts.remove')}>
          <span>{t('settings.accounts.removeConfirm', { name: account.name })}</span>
          <Button type="button" size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(account.name)} data-testid="account-remove-confirm">
            <Trash2 aria-hidden="true" />
            {t('settings.accounts.remove')}
          </Button>
          <Button type="button" size="sm" onClick={() => setConfirming(false)}>
            {t('settings.accounts.cancel')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={onEdit} data-testid="account-edit">
            <Pencil aria-hidden="true" />
            {t('settings.accounts.edit')}
          </Button>
          <Button type="button" size="sm" variant="danger" onClick={() => setConfirming(true)} data-testid="account-remove">
            <Trash2 aria-hidden="true" />
            {t('settings.accounts.remove')}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger" data-testid="account-row-error">
          {error}
        </p>
      )}
    </li>
  );
}

/** Settings → "Accounts (optional)". */
export function Accounts(): React.JSX.Element {
  const ready = useEngineReady();
  const info = useAccountsInfo();
  const [editing, setEditing] = useState<AccountSummary | 'new' | null>(null);
  const data = info.data;
  const problem = errorText(info.error) ?? data?.problem ?? null;
  return (
    <Card aria-labelledby="settings-accounts" id="accounts-card" data-testid="settings-accounts">
      <CardHeader
        id="settings-accounts"
        title={t('settings.accounts')}
        actions={
          editing === null && (
            <Button type="button" size="sm" disabled={!ready || !data || !!data.problem} onClick={() => setEditing('new')} data-testid="account-add">
              <Plus aria-hidden="true" />
              {t('settings.accounts.add')}
            </Button>
          )
        }
      />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.accounts.intro')}</p>
      {!ready ? (
        <p className="px-4 py-3 text-sm text-fg-muted">{t('settings.accounts.offline')}</p>
      ) : problem ? (
        <p role="alert" className="px-4 py-3 text-sm text-warning" data-testid="accounts-problem">
          {problem}
        </p>
      ) : data && data.accounts.length === 0 ? (
        <p className="px-4 py-3 text-sm text-fg-muted" data-testid="accounts-none">
          {t('settings.accounts.none')}
        </p>
      ) : (
        <ul className="mt-2" data-testid="accounts-list">
          {data?.accounts.map((account) => <AccountRow key={account.name} account={account} onEdit={() => setEditing(account)} />)}
        </ul>
      )}
      {editing !== null && <AccountForm key={editing === 'new' ? '' : editing.name} account={editing === 'new' ? null : editing} onDone={() => setEditing(null)} />}
      {data && !data.keysProtected && (
        <p className="inline-flex items-start gap-1.5 px-4 py-3 text-sm text-warning" data-testid="accounts-unprotected">
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {t('settings.accounts.unprotected')}
        </p>
      )}
    </Card>
  );
}

/** Settings → "Email": the daily cap, the postal address marketing mail carries, and who is never mailed. */
export function Email(): React.JSX.Element {
  const ready = useEngineReady();
  const info = useAccountsInfo();
  const save = useMailSettings();
  const unsuppress = useUnsuppress();
  const data = info.data;
  const savedLimit = data?.mail.dailyLimit;
  const savedPostal = data?.mail.postalAddress ?? '';
  const [limit, setLimit] = useState('');
  const [postal, setPostal] = useState('');
  useEffect(() => setLimit(savedLimit === undefined ? '' : String(savedLimit)), [savedLimit]);
  useEffect(() => setPostal(savedPostal), [savedPostal]);
  const n = Number(limit);
  const valid = limit.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 2000;
  const unchanged = n === savedLimit && postal.trim() === savedPostal;
  const mailAccounts = data?.accounts.filter((a) => a.services.includes('mail')) ?? [];
  const usable = ready && !!data && !data.problem;
  const error = errorText(save.error) ?? errorText(unsuppress.error);
  return (
    <Card aria-labelledby="settings-email" id="email-card" data-testid="settings-email">
      <CardHeader id="settings-email" title={t('settings.email')} />
      <p className="px-4 pt-3 text-sm text-fg-muted">{t('settings.email.intro')}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (valid && !unchanged) save.mutate({ dailyLimit: n, postalAddress: postal.trim() || null });
        }}
      >
        <Row label={t('settings.email.limit')}>
          <div className="flex flex-col gap-1.5">
            <Input
              type="number"
              inputMode="numeric"
              min={1}
              max={2000}
              className="w-24"
              aria-label={t('settings.email.limit')}
              value={limit}
              disabled={!usable}
              onChange={(event) => setLimit(event.target.value)}
              data-testid="email-limit"
            />
            <p className="text-sm text-fg-muted">{t('settings.email.limitHelp')}</p>
          </div>
        </Row>
        <Row label={t('settings.email.postal')}>
          <div className="flex flex-col gap-1.5">
            <Input
              className="w-96"
              aria-label={t('settings.email.postal')}
              placeholder={t('settings.email.postalPlaceholder')}
              value={postal}
              maxLength={300}
              disabled={!usable}
              onChange={(event) => setPostal(event.target.value)}
              data-testid="email-postal"
            />
            <p className="text-sm text-fg-muted">{t('settings.email.postalHelp')}</p>
          </div>
        </Row>
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <Button type="submit" size="sm" variant="primary" disabled={!usable || !valid || unchanged || save.isPending} data-testid="email-save">
            {t('settings.email.save')}
          </Button>
          {error && (
            <p role="alert" className="text-sm text-danger" data-testid="email-error">
              {error}
            </p>
          )}
        </div>
      </form>
      {mailAccounts.length > 0 && (
        <Row label={t('settings.email.sentToday')}>
          <ul className="flex flex-col gap-1 text-sm">
            {mailAccounts.map((a) => (
              <li key={a.name} data-testid="email-sent" data-account={a.name}>
                {t('settings.email.sentLine', { account: a.name, count: data?.sentToday[a.name] ?? 0, limit: savedLimit ?? 0 })}
              </li>
            ))}
          </ul>
        </Row>
      )}
      <Row label={t('settings.email.suppressed')}>
        {data && data.suppressed.length > 0 ? (
          <ul className="flex flex-col gap-2" data-testid="email-suppressed">
            {data.suppressed.map((s) => (
              <li key={s.address} className="flex flex-wrap items-center gap-2 text-sm" data-testid="suppressed" data-address={s.address}>
                <span className="font-medium">{s.address}</span>
                <span className="text-fg-muted">{[s.since ? t('settings.email.suppressedSince', { since: dateTime(s.since) }) : null, s.reason].filter(Boolean).join(' · ')}</span>
                <Button type="button" size="sm" variant="ghost" disabled={unsuppress.isPending} onClick={() => unsuppress.mutate(s.address)} data-testid="unsuppress">
                  {t('settings.email.unsuppress')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-fg-muted" data-testid="email-suppressed-none">
            {t('settings.email.suppressedNone')}
          </p>
        )}
      </Row>
    </Card>
  );
}
