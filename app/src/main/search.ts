// Web search for workflows (engine `web.search`; docs/decisions/0010-web-search.md).
//
// - The person picks one provider in Settings → Web search: the Brave Search API or the Mojeek
//   Search API with their own key, or their own SearXNG at an address they give. AEL does not
//   install, run or configure SearXNG: which engines it asks is the person's choice.
// - A key is kept by a SecretStore (Electron safeStorage, so the OS keychain) and reaches only the
//   engine, as AEL_KEY_BRAVE or AEL_KEY_MOJEEK when the engine starts. Never the renderer, a log,
//   the policy, the editor or a terminal command.
// - Choosing a provider is one policy change through PUT /v1/policy with the presence token: the
//   [web.search] table, and a web.search grant for that provider's endpoint alone. "None" removes
//   both. Nothing else in the policy changes.
import dns from 'node:dns/promises';
import net from 'node:net';
import { z } from 'zod';
import {
  SEARCH_ENDPOINTS,
  SEARCH_KEY_ENV,
  SEARCH_LABELS,
  SearchProviderSchema,
  type SearchInfo,
  type SearchKey,
  type SearchKeyProvider,
  type SearchUse,
} from '../shared/search';
import type { IpcResult } from '../shared/ipc';
import { plausibleKey, type KeyStore } from './cloud/cloud';
import { EngineRequestError } from './engine/client';
import type { InvokeContext } from './ipc';
import type { PresenceGate, PresenceGrant } from './presence';
import { HEADER, splitTables, tableNamed, withTables } from './setup/policy-models';

export class SearchError extends Error {
  constructor(
    readonly code: 'bad_key' | 'no_key' | 'in_use' | 'policy' | 'not_plain' | 'bad_url',
    message: string,
  ) {
    super(message);
  }
}

interface RequestOptions {
  body?: unknown;
  presence?: PresenceGrant;
}

export interface SearchDeps {
  client: { request(method: 'GET' | 'PUT', path: string, options?: RequestOptions): Promise<unknown> };
  keys: KeyStore;
  /** Restarts the engine, so that it starts with the keys saved now. */
  restartEngine(): Promise<unknown>;
  log: { info(area: string, message: string): void; warn(area: string, message: string): void };
  emit(info: SearchInfo): void;
  /** The addresses of a host name (tests replace it). */
  lookup?(host: string): Promise<string[]>;
}

const PolicyAnswer = z.looseObject({
  text: z.string().nullish(),
  problem: z.unknown().optional(),
  web: z
    .looseObject({
      search: z.looseObject({ provider: z.string(), url: z.string().nullish(), endpoint: z.string() }).nullish(),
      search_granted: z.boolean().nullish(),
    })
    .nullish(),
});

const KEY_PROVIDERS: SearchKeyProvider[] = ['brave', 'mojeek'];
const isSearchTable = tableNamed('web.search');
const PRIVATE = new net.BlockList();
for (const [address, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10],
] as const) {
  PRIVATE.addSubnet(address, prefix, 'ipv4');
}
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');

/** A loopback or private address (where plain http to a SearXNG is acceptable). */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  const family = net.isIP(bare);
  return family !== 0 && PRIVATE.check(bare, family === 4 ? 'ipv4' : 'ipv6');
}

/** The SearXNG address as the policy keeps it: http(s), no credentials, query or fragment, no trailing slash. */
export function searxngAddress(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SearchError('bad_url', 'Give the full address of your SearXNG, such as https://search.example.org or http://localhost:8888.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SearchError('bad_url', 'The address must start with https:// or http://.');
  if (url.username || url.password) throw new SearchError('bad_url', 'Leave the user name and password out of the address.');
  if (url.search || url.hash) throw new SearchError('bad_url', 'Give the address of the instance itself, without ?… or #….');
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/** The [web.search] table for a provider. */
export function searchSection(use: Exclude<SearchUse, { provider: 'none' }>, url?: string): string {
  const lines = [
    '# Web search for workflows (Settings → Web search). What a workflow searches for goes to this',
    '# provider. AEL writes this table when you choose one there; you can change it here too.',
    '[web.search]',
    `provider = ${JSON.stringify(use.provider)}`,
  ];
  if (use.provider === 'searxng') lines.push(`url = ${JSON.stringify(url ?? use.url)}`);
  return lines.join('\n') + '\n';
}

export function grantLine(endpoint: string): string {
  return `"web.search" = [${JSON.stringify(endpoint)}]  # Settings → Web search: workflows may search with this provider`;
}

/**
 * The policy with the "web.search" line of [permissions] replaced by `line` (removed when null;
 * added at the end of the table, or in a new [permissions] table, when there is none).
 */
export function withGrant(policy: string, line: string | null): string {
  const lines = policy.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  let firstHeader = -1;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const current = lines[i] ?? '';
    if (fence) {
      if (current.includes(fence)) fence = null;
      continue;
    }
    const header = HEADER.exec(current);
    if (header) {
      if (firstHeader < 0) firstHeader = i;
      if (start >= 0 && end === lines.length) end = i;
      if ((header[1] ?? '').replace(/["']/g, '') === 'permissions' && start < 0) start = i;
    }
    const quotes = (current.match(/"""|'''/g) ?? []).length;
    if (quotes % 2 === 1) fence = current.includes('"""') ? '"""' : "'''";
  }
  const out = [...lines];
  if (start < 0) {
    if (line === null) return policy;
    const block = ['[permissions]', line, ''];
    if (firstHeader < 0) {
      while (out.length && out[out.length - 1] === '') out.pop();
      return [...out, ...(out.length ? [''] : []), ...block].join('\n');
    }
    out.splice(firstHeader, 0, ...block);
    return out.join('\n');
  }
  const key = /^\s*(?:"web\.search"|'web\.search')\s*=/;
  const at = out.findIndex((l, i) => i > start && i < end && key.test(l));
  if (at >= 0) {
    const value = (out[at] ?? '').replace(/#.*$/, '');
    if ((value.match(/\[/g) ?? []).length !== (value.match(/\]/g) ?? []).length) {
      throw new SearchError('not_plain', 'The policy writes the web.search grant over several lines: change it in the policy file.');
    }
    if (line === null) out.splice(at, 1);
    else out[at] = line;
    return out.join('\n');
  }
  if (line === null) return policy;
  let last = start;
  for (let i = start + 1; i < end; i += 1) if (/^\s*[^\s#]/.test(lines[i] ?? '')) last = i;
  out.splice(last + 1, 0, line);
  return out.join('\n');
}

/** The policy without its [web.search] table (and the comment lines just above it). */
function withoutSearch(text: string): string {
  const { rest } = splitTables(text, isSearchTable);
  return rest.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n*$/, '\n');
}

export class SearchManager {
  constructor(private readonly deps: SearchDeps) {}

  /** The keys the engine starts with: AEL_KEY_BRAVE and AEL_KEY_MOJEEK, from the key store only. */
  engineKeys(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const provider of KEY_PROVIDERS) {
      try {
        const key = this.deps.keys.get(provider);
        if (key) out[SEARCH_KEY_ENV[provider]] = key;
      } catch (error) {
        this.deps.log.warn('search', `the saved ${provider} key cannot be read (${error instanceof Error ? error.message : String(error)}); save it again in Settings`);
      }
    }
    return out;
  }

  private hasKey(provider: SearchKeyProvider): boolean {
    try {
      return this.deps.keys.names().includes(provider);
    } catch {
      return false;
    }
  }

  async info(): Promise<SearchInfo> {
    const base = {
      keysProtected: this.deps.keys.protected,
      keys: { brave: this.hasKey('brave'), mojeek: this.hasKey('mojeek') },
    };
    try {
      const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
      if (!answer.web) {
        const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
        return { ...base, provider: null, url: null, endpoint: null, granted: false, problem };
      }
      const search = answer.web.search;
      const provider = search ? SearchProviderSchema.safeParse(search.provider) : null;
      const endpoint = search?.endpoint ?? null;
      return {
        ...base,
        provider: provider?.success ? provider.data : null,
        url: search?.url ?? null,
        endpoint,
        granted: answer.web.search_granted === true,
      };
    } catch (error) {
      return { ...base, provider: null, url: null, endpoint: null, granted: false, problem: error instanceof Error ? error.message : String(error) };
    }
  }

  async setKey(provider: SearchKeyProvider, key: string): Promise<SearchInfo> {
    const value = key.trim();
    if (!plausibleKey(value)) throw new SearchError('bad_key', 'That does not look like an API key. Paste the key alone, without spaces.');
    this.deps.keys.set(provider, value);
    this.deps.log.info(
      'search',
      `saved the ${SEARCH_LABELS[provider]} key (${this.deps.keys.protected ? 'encrypted with the OS keychain' : 'this system has no keychain: kept in an owner-only file'}); restarting the engine to pass it on`,
    );
    await this.deps.restartEngine();
    return this.changed();
  }

  async removeKey(provider: SearchKeyProvider): Promise<SearchInfo> {
    if ((await this.info()).provider === provider) {
      throw new SearchError('in_use', `Workflows search with the ${SEARCH_LABELS[provider]}: choose another provider, or Off, first.`);
    }
    this.deps.keys.delete(provider);
    this.deps.log.info('search', `removed the ${SEARCH_LABELS[provider]} key; restarting the engine`);
    await this.deps.restartEngine();
    return this.changed();
  }

  /** Chooses the provider workflows search with, or none. One click, one policy change. */
  async use(request: SearchUse, grant: PresenceGrant): Promise<SearchInfo> {
    const answer = PolicyAnswer.parse(await this.deps.client.request('GET', '/v1/policy'));
    if (!answer.web) {
      const problem = typeof answer.problem === 'string' ? answer.problem : 'the policy cannot be read';
      throw new SearchError('policy', `Fix the policy first (Settings → Policy): ${problem}`);
    }
    const text = answer.text ?? '';
    let next: string;
    if (request.provider === 'none') {
      next = withGrant(withoutSearch(text), null);
    } else {
      let url: string | undefined;
      let endpoint: string;
      if (request.provider === 'searxng') {
        url = searxngAddress(request.url);
        await this.checkPlainHttp(url);
        endpoint = `${url}/search`;
      } else {
        if (!this.hasKey(request.provider)) throw new SearchError('no_key', `Save your ${SEARCH_LABELS[request.provider]} key first.`);
        endpoint = SEARCH_ENDPOINTS[request.provider];
      }
      next = withGrant(withTables(text, isSearchTable, searchSection(request, url)).text, grantLine(endpoint));
    }
    await this.deps.client.request('PUT', '/v1/policy', { body: { text: next }, presence: grant });
    this.deps.log.info(
      'search',
      request.provider === 'none'
        ? 'workflows can no longer search the web (a click in Settings)'
        : `workflows now search the web with ${SEARCH_LABELS[request.provider]} (a click in Settings)`,
    );
    return this.changed();
  }

  /** Plain http only to this machine or a private network: anywhere else, searches would travel unencrypted. */
  private async checkPlainHttp(url: string): Promise<void> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') return;
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    let addresses: string[];
    if (net.isIP(host)) addresses = [host];
    else if (host === 'localhost' || host.endsWith('.localhost')) addresses = ['127.0.0.1'];
    else {
      try {
        addresses = await (this.deps.lookup ?? defaultLookup)(host);
      } catch {
        throw new SearchError('bad_url', `${host} cannot be found. Check the address of your SearXNG.`);
      }
    }
    if (addresses.length === 0 || !addresses.every(isPrivateAddress)) {
      throw new SearchError('bad_url', 'Plain http would send your searches unencrypted over the internet: use the https:// address of your SearXNG.');
    }
  }

  private async changed(): Promise<SearchInfo> {
    const info = await this.info();
    this.deps.emit(info);
    return info;
  }
}

async function defaultLookup(host: string): Promise<string[]> {
  return (await dns.lookup(host, { all: true })).map((a) => a.address);
}

// ---------------------------------------------------------------- IPC handlers

async function guard<T>(work: () => T | Promise<T>): Promise<IpcResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    if (error instanceof SearchError || error instanceof EngineRequestError) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

/** Settings → Web search. Choosing a provider needs a click or a key press on the button just before. */
export function searchHandlers(search: SearchManager, presence: PresenceGate, log: { warn(area: string, message: string): void }) {
  return {
    searchInfo: () => guard(() => search.info()),
    searchSetKey: (_: InvokeContext, request: SearchKey) => guard(() => search.setKey(request.provider, request.key)),
    searchRemoveKey: (_: InvokeContext, provider: SearchKeyProvider) => guard(() => search.removeKey(provider)),
    searchUse: ({ sender }: InvokeContext, request: SearchUse) =>
      guard(() => {
        const grant = presence.consume(sender.id);
        if (!grant) {
          log.warn('search', 'refused to change the search provider: no click or key press in the app just before');
          throw new EngineRequestError('presence_required', 'Choose it with a click or a key press on the button.');
        }
        return search.use(request, grant);
      }),
  };
}
