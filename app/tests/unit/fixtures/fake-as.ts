// An MCP server with its own OAuth authorization server, on loopback, for the sign-in tests: the 401 with
// resource_metadata, protected resource and authorization server metadata, dynamic registration, an
// authorize endpoint that redirects straight back with a code, and a token endpoint that checks PKCE,
// the redirect URI and the resource parameter.
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeAsOptions {
  /** Answer the MCP request with a 401 that names the metadata (else only the well-known address has it). */
  challenge?: boolean;
  scope?: string;
  cimd?: boolean;
  dcr?: boolean;
  s256?: boolean;
  /** Send iss with the code (and say so in the metadata). */
  iss?: boolean | 'wrong';
  /** The protected resource metadata names this resource instead. */
  resource?: string;
  issuer?: string;
  authMethods?: string[];
  refreshToken?: boolean;
}

/** An MCP server with its own authorization server, on loopback. */
export class FakeAs {
  readonly server: http.Server;
  base = '';
  readonly seen: { method: string; path: string; form?: URLSearchParams; headers: http.IncomingHttpHeaders }[] = [];
  readonly codes = new Map<string, { challenge: string; redirect: string; resource: string; clientId: string; scope: string }>();
  readonly registered: Record<string, unknown>[] = [];
  issued = 0;

  constructor(readonly options: FakeAsOptions = {}) {
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  get issuer(): string {
    return this.options.issuer ?? this.base;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.base);
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const form = req.headers['content-type']?.startsWith('application/x-www-form-urlencoded') ? new URLSearchParams(body) : undefined;
    this.seen.push({ method: req.method ?? '', path: url.pathname, ...(form ? { form } : {}), headers: req.headers });
    const json = (status: number, data: unknown, headers: Record<string, string> = {}): void => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(data));
    };
    const o = this.options;
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const auth = req.headers.authorization ?? '';
      if (auth.startsWith('Bearer at-')) return json(200, { jsonrpc: '2.0', id: 1, result: {} });
      const challenge = o.challenge === false ? 'Bearer realm="x"' : `Bearer realm="x", resource_metadata="${this.base}/.well-known/oauth-protected-resource/mcp"${o.scope ? `, scope="${o.scope}"` : ''}`;
      return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': challenge });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json(200, { resource: o.resource ?? `${this.base}/mcp`, authorization_servers: [this.issuer], scopes_supported: ['read', 'write'] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.base}/authorize`,
        token_endpoint: `${this.base}/token`,
        ...(o.dcr !== false ? { registration_endpoint: `${this.base}/register` } : {}),
        ...(o.s256 !== false ? { code_challenge_methods_supported: ['S256'] } : {}),
        ...(o.cimd ? { client_id_metadata_document_supported: true } : {}),
        ...(o.iss ? { authorization_response_iss_parameter_supported: true } : {}),
        token_endpoint_auth_methods_supported: o.authMethods ?? ['none'],
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const data = JSON.parse(body) as Record<string, unknown>;
      this.registered.push(data);
      const secret = data.token_endpoint_auth_method !== 'none';
      return json(201, { client_id: `dcr-${this.registered.length}`, ...(secret ? { client_secret: 'dcr-secret' } : {}), token_endpoint_auth_method: data.token_endpoint_auth_method });
    }
    if (url.pathname === '/authorize') {
      const p = url.searchParams;
      if (p.get('code_challenge_method') !== 'S256' || !p.get('resource')) return json(400, { error: 'invalid_request' });
      const code = `code-${this.codes.size + 1}`;
      this.codes.set(code, { challenge: p.get('code_challenge') ?? '', redirect: p.get('redirect_uri') ?? '', resource: p.get('resource') ?? '', clientId: p.get('client_id') ?? '', scope: p.get('scope') ?? '' });
      const back = new URL(p.get('redirect_uri') ?? '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', p.get('state') ?? '');
      if (o.iss) back.searchParams.set('iss', o.iss === 'wrong' ? 'https://elsewhere.example' : this.issuer);
      res.writeHead(302, { Location: back.toString() });
      return void res.end();
    }
    if (url.pathname === '/token' && form) {
      if (form.get('grant_type') === 'authorization_code') {
        const code = this.codes.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (!code || createHash('sha256').update(verifier).digest('base64url') !== code.challenge || form.get('redirect_uri') !== code.redirect || form.get('resource') !== code.resource) {
          return json(400, { error: 'invalid_grant' });
        }
        this.codes.delete(form.get('code') ?? '');
        this.issued += 1;
        return json(200, { access_token: `at-${this.issued}`, token_type: 'Bearer', expires_in: 3600, ...(o.refreshToken !== false ? { refresh_token: `rt-${this.issued}` } : {}), scope: code.scope });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (!form.get('refresh_token')?.startsWith('rt-') || !form.get('resource')) return json(400, { error: 'invalid_grant' });
        this.issued += 1;
        return json(200, { access_token: `at-${this.issued}`, token_type: 'Bearer', expires_in: 3600, refresh_token: `rt-${this.issued}` });
      }
    }
    json(404, { error: 'not_found' });
  }
}
