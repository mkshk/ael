// Signing in to MCP servers (main/integrations/mcp-oauth.ts): discovery from the 401 or the well-known
// addresses, the issuer check, PKCE with S256 required, registration (own client > metadata document >
// dynamic registration), the resource parameter in both requests, and the iss check of RFC 9207.
import { afterEach, describe, expect, it } from 'vitest';
import {
  authorizeUrl,
  checkIssuer,
  CIMD_CLIENT_ID,
  discover,
  exchangeCode,
  issuerMetadataUrls,
  McpSignInError,
  parseChallenge,
  refreshTokens,
  register,
  scopeUnion,
  type Discovery,
  type HttpFetch,
} from '../../src/main/integrations/mcp-oauth';
import { FakeAs, type FakeAsOptions } from './fixtures/fake-as';

const servers: FakeAs[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

async function fakeAs(options: FakeAsOptions = {}): Promise<FakeAs> {
  const as = await new FakeAs(options).start();
  servers.push(as);
  return as;
}

const realFetch: HttpFetch = (url, init) => fetch(url, init);

describe('the challenge and the metadata addresses', () => {
  it('reads resource_metadata, scope and error from WWW-Authenticate', () => {
    expect(parseChallenge('Bearer realm="OAuth", resource_metadata="https://x.example/.well-known/oauth-protected-resource/mcp", scope="read write"')).toEqual({
      resourceMetadata: 'https://x.example/.well-known/oauth-protected-resource/mcp',
      scope: 'read write',
    });
    expect(parseChallenge('Bearer error="insufficient_scope", scope="a b"').error).toBe('insufficient_scope');
    expect(parseChallenge(null)).toEqual({});
  });

  it('tries the issuer metadata addresses in the order the MCP spec gives', () => {
    expect(issuerMetadataUrls('https://as.example')).toEqual(['https://as.example/.well-known/oauth-authorization-server', 'https://as.example/.well-known/openid-configuration']);
    expect(issuerMetadataUrls('https://as.example/tenant/')).toEqual([
      'https://as.example/.well-known/oauth-authorization-server/tenant',
      'https://as.example/.well-known/openid-configuration/tenant',
      'https://as.example/tenant/.well-known/openid-configuration',
    ]);
  });

  it('keeps scopes as a set', () => {
    expect(scopeUnion('read write', ['write', 'admin'], null)).toEqual(['read', 'write', 'admin']);
  });
});

describe('discovery', () => {
  it('follows the 401 to the resource and the authorization server', async () => {
    const as = await fakeAs({ scope: 'read', iss: true });
    const found = await discover(`${as.base}/mcp`, realFetch);
    expect(found).toMatchObject({ resource: `${as.base}/mcp`, issuer: as.base, tokenEndpoint: `${as.base}/token`, registrationEndpoint: `${as.base}/register`, issParameter: true, scopes: ['read'] });
  });

  it('falls back to the well-known address, and to the scopes the metadata lists', async () => {
    const as = await fakeAs({ challenge: false });
    const found = await discover(`${as.base}/mcp`, realFetch);
    expect(found.scopes).toEqual(['read', 'write']);
  });

  it('refuses metadata for another resource, another issuer, or without S256', async () => {
    const other = await fakeAs({ resource: 'https://elsewhere.example/mcp' });
    await expect(discover(`${other.base}/mcp`, realFetch)).rejects.toThrow(/another resource/);
    const issuer = await fakeAs({ issuer: 'http://127.0.0.1:1' });
    await expect(discover(`${issuer.base}/mcp`, realFetch)).rejects.toThrow(/metadata/);
    const plain = await fakeAs({ s256: false });
    await expect(discover(`${plain.base}/mcp`, realFetch)).rejects.toThrow(/S256/);
  });

  it('refuses plain http to other computers', async () => {
    await expect(discover('http://mcp.example.com/mcp', realFetch)).rejects.toBeInstanceOf(McpSignInError);
  });
});

describe('registration', () => {
  const discovery = (over: Partial<Discovery> = {}): Discovery => ({
    resource: 'https://mcp.example/mcp',
    issuer: 'https://as.example',
    authorizationEndpoint: 'https://as.example/authorize',
    tokenEndpoint: 'https://as.example/token',
    registrationEndpoint: 'https://as.example/register',
    cimd: false,
    issParameter: false,
    authMethods: ['none'],
    scopes: [],
    ...over,
  });
  const noFetch: HttpFetch = async () => {
    throw new Error('no request expected');
  };

  it('uses the person’s own client first, then AEL’s metadata document when it is served', async () => {
    expect(await register(discovery({ cimd: true }), { own: { clientId: 'mine' }, redirectUri: 'http://127.0.0.1:1/callback', cimdAvailable: async () => true }, noFetch)).toMatchObject({ clientId: 'mine', how: 'own', authMethod: 'none' });
    expect(await register(discovery({ cimd: true }), { redirectUri: 'http://127.0.0.1:1/callback', cimdAvailable: async () => true }, noFetch)).toMatchObject({ clientId: CIMD_CLIENT_ID, how: 'cimd' });
  });

  it('registers as a native public client when the document is not served yet', async () => {
    const as = await fakeAs();
    const found = await discover(`${as.base}/mcp`, realFetch);
    const client = await register({ ...found, cimd: true }, { redirectUri: 'http://127.0.0.1:5/callback', cimdAvailable: async () => false }, realFetch);
    expect(client).toEqual({ clientId: 'dcr-1', authMethod: 'none', how: 'dcr' });
    expect(as.registered[0]).toMatchObject({ application_type: 'native', redirect_uris: ['http://127.0.0.1:5/callback'], token_endpoint_auth_method: 'none' });
  });

  it('takes a secret where the server allows no public clients, and needs a client ID where it cannot register', async () => {
    const as = await fakeAs({ authMethods: ['client_secret_basic'] });
    const found = await discover(`${as.base}/mcp`, realFetch);
    expect(await register(found, { redirectUri: 'http://127.0.0.1:5/callback', cimdAvailable: async () => false }, realFetch)).toMatchObject({ clientSecret: 'dcr-secret', authMethod: 'client_secret_basic' });
    await expect(register(discovery({ registrationEndpoint: null }), { redirectUri: 'x', cimdAvailable: async () => false }, noFetch)).rejects.toThrow(/client ID/);
  });
});

describe('the code and the tokens', () => {
  it('asks with PKCE S256 and the resource, checks iss, and gets tokens for that resource', async () => {
    const as = await fakeAs({ iss: true });
    const found = await discover(`${as.base}/mcp`, realFetch);
    const url = new URL(authorizeUrl(found, { clientId: 'c', authMethod: 'none', how: 'dcr' }, { redirectUri: 'http://127.0.0.1:9/callback', scopes: ['read'], state: 's', challenge: 'ch' }));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ response_type: 'code', client_id: 'c', code_challenge_method: 'S256', resource: `${as.base}/mcp`, scope: 'read', state: 's' });
    expect(() => checkIssuer(new URLSearchParams({ code: 'x' }), found)).toThrow(/iss/);
    expect(() => checkIssuer(new URLSearchParams({ code: 'x', iss: 'https://evil.example' }), found)).toThrow(/iss/);
    expect(() => checkIssuer(new URLSearchParams({ code: 'x', iss: as.base }), found)).not.toThrow();
    expect(() => checkIssuer(new URLSearchParams({ code: 'x' }), { ...found, issParameter: false })).not.toThrow();
  });

  it('sends the client secret in the Basic header or the form, as registered', async () => {
    const as = await fakeAs();
    const target = { tokenEndpoint: `${as.base}/token`, resource: `${as.base}/mcp`, clientId: 'id with space', clientSecret: 's:cret', authMethod: 'client_secret_basic' as const };
    await refreshTokens(target, 'rt-1', realFetch);
    const basic = as.seen.at(-1)!;
    expect(basic.headers.authorization).toBe(`Basic ${Buffer.from('id+with+space:s%3Acret').toString('base64')}`);
    expect(basic.form?.get('client_id')).toBeNull();
    await refreshTokens({ ...target, authMethod: 'client_secret_post' }, 'rt-1', realFetch);
    expect(as.seen.at(-1)!.form?.get('client_secret')).toBe('s:cret');
    await expect(exchangeCode({ ...target, authMethod: 'none' }, 'nope', 'v', 'r', realFetch)).rejects.toMatchObject({ code: 'refused' });
  });
});
