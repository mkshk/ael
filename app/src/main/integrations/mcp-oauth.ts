// Signing in to MCP servers over HTTP (the MCP authorization spec, 2025-11-25 and 2026-07-28;
// docs/decisions/0014-integrations-and-triggers.md, item 5). The app holds the sign-in; the engine asks
// for an access token for each server over GET /v1/accounts/jobs (`kind: "mcp"`).
//
// - Discovery: the server's 401 names its protected resource metadata (RFC 9728), else the well-known
//   addresses; the metadata names the authorization server, whose metadata (RFC 8414, or OpenID
//   Connect discovery) must carry the same issuer.
// - Registration, in this order: the person's own client ID; AEL's client ID metadata document
//   (https://ael.run/mcp/client.json) where the server supports those; dynamic client registration
//   (RFC 7591) as a native app. A server with none of these needs the person's client ID.
// - The authorization code flow with PKCE, which must offer S256 (refused otherwise), in the system
//   browser with a loopback redirect (RFC 8252). The `resource` parameter (RFC 8707) names the server
//   in both requests, so a token is good for that server only. The `iss` the browser comes back with
//   must be the issuer (RFC 9207).
// - Scopes: the 401's scope, else what the metadata lists. A 403 insufficient_scope later adds the
//   scope the server asked for: the next sign-in asks for all of them.
import { createHash, randomBytes } from 'node:crypto';
import { OAuthError, pkce } from '../accounts/oauth';

export const CIMD_CLIENT_ID = 'https://ael.run/mcp/client.json';
export const REDIRECT_PATH = '/callback';
const PROTOCOL_VERSION = '2026-07-28';

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type HttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' | 'follow' | 'error' },
) => Promise<HttpResponse>;

export class McpSignInError extends Error {
  constructor(
    readonly code: 'discovery' | 'unsupported' | 'register' | 'refused' | 'failed' | 'cancelled',
    message: string,
  ) {
    super(message);
  }
}

/** What a server's WWW-Authenticate header says (RFC 6750, section 3; RFC 9728, section 5.1). */
export function parseChallenge(header: string | null): { resourceMetadata?: string; scope?: string; error?: string } {
  const out: { resourceMetadata?: string; scope?: string; error?: string } = {};
  if (!header) return out;
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let m = re.exec(header); m; m = re.exec(header)) {
    const key = (m[1] ?? '').toLowerCase();
    const value = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
    if (key === 'resource_metadata') out.resourceMetadata = value;
    else if (key === 'scope') out.scope = value;
    else if (key === 'error') out.error = value;
  }
  return out;
}

/** https, or plain http to this computer (tests and local servers). */
function safeUrl(raw: unknown, what: string): URL {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new McpSignInError('discovery', `${what} is not a URL`);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new McpSignInError('discovery', `${what} must be https`);
  if (url.username || url.password) throw new McpSignInError('discovery', `${what} must not carry a user or password`);
  return url;
}

async function getJson(fetcher: HttpFetch, url: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetcher(url, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000), redirect: 'error' });
    if (response.status !== 200) return null;
    const data = await response.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

export interface Discovery {
  /** The protected resource: the `resource` parameter of both requests. */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  cimd: boolean;
  /** The server sends `iss` with the code and says so. */
  issParameter: boolean;
  authMethods: string[];
  /** What to ask for: the 401's scope, else the metadata's list. */
  scopes: string[];
}

/** A resource identifier the server URL falls under: the same origin, and a path that is a prefix of the server's. */
function covers(resource: URL, server: URL): boolean {
  if (resource.origin !== server.origin) return false;
  const base = resource.pathname.replace(/\/+$/, '');
  const path = server.pathname.replace(/\/+$/, '');
  return path === base || path.startsWith(`${base}/`);
}

/** The candidate metadata addresses of an issuer (the MCP spec's order for issuers with and without a path). */
export function issuerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  if (!path) return [`${url.origin}/.well-known/oauth-authorization-server`, `${url.origin}/.well-known/openid-configuration`];
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

export async function discover(serverUrl: string, fetcher: HttpFetch): Promise<Discovery> {
  const server = safeUrl(serverUrl, 'the server address');
  // One request without a token: a server that needs a sign-in answers 401 and points to its metadata.
  let challenge: ReturnType<typeof parseChallenge> = {};
  try {
    const response = await fetcher(server.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL_VERSION,
        'Mcp-Method': 'server/discover',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
    });
    if (response.status === 401) challenge = parseChallenge(response.headers.get('WWW-Authenticate'));
  } catch (error) {
    throw new McpSignInError('discovery', `the server cannot be reached (${error instanceof Error ? error.message : String(error)})`);
  }
  const path = server.pathname.replace(/\/+$/, '');
  const candidates = challenge.resourceMetadata
    ? [safeUrl(challenge.resourceMetadata, 'the resource metadata address').href]
    : [`${server.origin}/.well-known/oauth-protected-resource${path}`, `${server.origin}/.well-known/oauth-protected-resource`];
  let prm: Record<string, unknown> | null = null;
  for (const candidate of candidates) if ((prm = await getJson(fetcher, candidate))) break;
  if (!prm) throw new McpSignInError('discovery', 'the server publishes no protected resource metadata, so AEL cannot find where to sign in');
  const resource = typeof prm.resource === 'string' ? prm.resource : '';
  if (!resource || !covers(safeUrl(resource, 'the resource'), server)) {
    throw new McpSignInError('discovery', `the server's metadata is for another resource (${resource.slice(0, 200) || 'none'})`);
  }
  const issuer = strings(prm.authorization_servers)[0];
  if (!issuer) throw new McpSignInError('discovery', 'the server names no authorization server');
  safeUrl(issuer, 'the authorization server');
  let meta: Record<string, unknown> | null = null;
  for (const candidate of issuerMetadataUrls(issuer)) if ((meta = await getJson(fetcher, candidate))) break;
  if (!meta) throw new McpSignInError('discovery', `the authorization server ${issuer} publishes no metadata`);
  if (meta.issuer !== issuer) throw new McpSignInError('discovery', `the authorization server's metadata is for another issuer (${String(meta.issuer).slice(0, 200)})`);
  // RFC 7636 says a server that does not list its methods may still support S256; the MCP spec says to refuse.
  if (!strings(meta.code_challenge_methods_supported).includes('S256')) {
    throw new McpSignInError('unsupported', 'the authorization server does not offer PKCE with S256, which AEL requires');
  }
  const authorizationEndpoint = safeUrl(meta.authorization_endpoint, 'the authorization endpoint').href;
  const tokenEndpoint = safeUrl(meta.token_endpoint, 'the token endpoint').href;
  const registrationEndpoint = typeof meta.registration_endpoint === 'string' ? safeUrl(meta.registration_endpoint, 'the registration endpoint').href : null;
  const scopes = challenge.scope ? challenge.scope.split(/\s+/).filter(Boolean) : strings(prm.scopes_supported);
  return {
    resource,
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    cimd: meta.client_id_metadata_document_supported === true,
    issParameter: meta.authorization_response_iss_parameter_supported === true,
    authMethods: strings(meta.token_endpoint_auth_methods_supported),
    scopes,
  };
}

export interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  /** How the client authenticates at the token endpoint. */
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  how: 'own' | 'cimd' | 'dcr';
}

/** The client to sign in with: the person's own, AEL's metadata document, or one registered now. */
export async function register(
  discovery: Discovery,
  options: { own?: { clientId: string; clientSecret?: string }; redirectUri: string; cimdAvailable(): Promise<boolean> },
  fetcher: HttpFetch,
): Promise<RegisteredClient> {
  if (options.own?.clientId) {
    const secret = options.own.clientSecret;
    return { clientId: options.own.clientId, ...(secret ? { clientSecret: secret } : {}), authMethod: secret ? 'client_secret_post' : 'none', how: 'own' };
  }
  if (discovery.cimd && (await options.cimdAvailable())) return { clientId: CIMD_CLIENT_ID, authMethod: 'none', how: 'cimd' };
  if (!discovery.registrationEndpoint) {
    throw new McpSignInError('register', 'this server does not let AEL register by itself: make an OAuth client for AEL with its provider, and give its client ID');
  }
  // A public client where the server allows one; else a secret, which the app keeps in the key store.
  const method = discovery.authMethods.length === 0 || discovery.authMethods.includes('none')
    ? 'none'
    : discovery.authMethods.includes('client_secret_post')
      ? 'client_secret_post'
      : discovery.authMethods.includes('client_secret_basic')
        ? 'client_secret_basic'
        : null;
  if (!method) throw new McpSignInError('register', 'the authorization server accepts no client authentication AEL can do');
  let response: HttpResponse;
  try {
    response = await fetcher(discovery.registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'AEL',
        client_uri: 'https://ael.run',
        redirect_uris: [options.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: method,
        application_type: 'native',
      }),
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    });
  } catch (error) {
    throw new McpSignInError('register', `the registration endpoint cannot be reached (${error instanceof Error ? error.message : String(error)})`);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status >= 300 || typeof data.client_id !== 'string' || !data.client_id) {
    const said = typeof data.error_description === 'string' ? `: ${data.error_description.slice(0, 200)}` : '';
    throw new McpSignInError('register', `the server refused to register AEL (${typeof data.error === 'string' ? data.error : `HTTP ${response.status}`}${said})`);
  }
  const secret = typeof data.client_secret === 'string' && data.client_secret ? data.client_secret : undefined;
  const granted = typeof data.token_endpoint_auth_method === 'string' ? data.token_endpoint_auth_method : method;
  const authMethod = granted === 'client_secret_basic' || granted === 'client_secret_post' ? granted : 'none';
  return { clientId: data.client_id, ...(secret ? { clientSecret: secret } : {}), authMethod: secret ? authMethod : 'none', how: 'dcr' };
}

export function authorizeUrl(discovery: Discovery, client: RegisteredClient, options: { redirectUri: string; scopes: string[]; state: string; challenge: string }): string {
  const url = new URL(discovery.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    code_challenge: options.challenge,
    code_challenge_method: 'S256',
    resource: discovery.resource,
  };
  if (options.scopes.length) params.scope = options.scopes.join(' ');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/** RFC 9207: the `iss` the browser came back with must be the issuer; a server that promises one must send it. */
export function checkIssuer(params: URLSearchParams | null, discovery: Pick<Discovery, 'issuer' | 'issParameter'>): void {
  const iss = params?.get('iss') ?? null;
  if (iss === null ? discovery.issParameter : iss !== discovery.issuer) {
    throw new McpSignInError('refused', 'the answer did not come from the authorization server AEL asked (iss)');
  }
}

export interface McpTokens {
  accessToken: string;
  expiresIn: number;
  refreshToken: string | null;
  /** The scopes granted, when the server says (else those asked for). */
  scope: string | null;
}

export interface TokenTarget {
  tokenEndpoint: string;
  resource: string;
  clientId: string;
  clientSecret?: string;
  authMethod: RegisteredClient['authMethod'];
}

async function tokenRequest(target: TokenTarget, form: Record<string, string>, fetcher: HttpFetch): Promise<McpTokens> {
  const body = new URLSearchParams({ ...form, resource: target.resource });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (target.authMethod === 'client_secret_basic' && target.clientSecret) {
    // RFC 6749, section 2.3.1: both parts form-encoded before base64.
    const enc = (v: string): string => encodeURIComponent(v).replace(/%20/g, '+');
    headers.Authorization = `Basic ${Buffer.from(`${enc(target.clientId)}:${enc(target.clientSecret)}`).toString('base64')}`;
  } else {
    body.set('client_id', target.clientId);
    if (target.authMethod === 'client_secret_post' && target.clientSecret) body.set('client_secret', target.clientSecret);
  }
  let response: HttpResponse;
  try {
    response = await fetcher(target.tokenEndpoint, { method: 'POST', headers, body: body.toString(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
  } catch (error) {
    throw new OAuthError('failed', `the sign-in server cannot be reached (${error instanceof Error ? error.message : String(error)})`);
  }
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.status >= 400 || typeof data.access_token !== 'string' || !data.access_token) {
    const code = typeof data.error === 'string' ? data.error : `HTTP ${response.status}`;
    const said = typeof data.error_description === 'string' ? data.error_description.split('\n')[0]?.slice(0, 200) : '';
    const refused = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope', 'invalid_target'].includes(code);
    throw new OAuthError(refused ? 'refused' : 'failed', `${code}${said ? `: ${said}` : ''}`);
  }
  if (typeof data.token_type === 'string' && data.token_type.toLowerCase() !== 'bearer') {
    throw new OAuthError('refused', `the server gave a ${data.token_type.slice(0, 40)} token; MCP needs a bearer token`);
  }
  const expires = Number(data.expires_in ?? 3600);
  return {
    accessToken: data.access_token,
    expiresIn: Number.isFinite(expires) && expires > 0 ? expires : 3600,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null,
    scope: typeof data.scope === 'string' ? data.scope : null,
  };
}

export function exchangeCode(target: TokenTarget, code: string, verifier: string, redirectUri: string, fetcher: HttpFetch): Promise<McpTokens> {
  return tokenRequest(target, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, fetcher);
}

export function refreshTokens(target: TokenTarget, refreshToken: string, fetcher: HttpFetch): Promise<McpTokens> {
  return tokenRequest(target, { grant_type: 'refresh_token', refresh_token: refreshToken }, fetcher);
}

/** A random state, and the PKCE pair. */
export function freshProof(): { state: string; verifier: string; challenge: string } {
  const proof = pkce();
  return { state: randomBytes(24).toString('base64url'), ...proof };
}

/** The scopes as a set, in a stable order. */
export function scopeUnion(...lists: (string | string[] | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const list of lists) for (const s of (Array.isArray(list) ? list : (list ?? '').split(/\s+/)).filter(Boolean)) out.add(s);
  return [...out];
}

/** A short fingerprint of a server URL: a sign-in is for one URL, and lapses when it changes. */
export function urlTag(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 16);
}
