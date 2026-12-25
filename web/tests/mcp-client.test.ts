import { describe, expect, it } from 'vitest';
import { GET } from '../app/mcp/client.json/route';
import { MCP_CLIENT_ID } from '../lib/mcp-client';

describe('the MCP client metadata document', () => {
  it('is served at its own client_id, as a public native client with loopback redirects', async () => {
    const response = GET();
    expect(response.headers.get('Content-Type')).toBe('application/json');
    const doc = await response.json();
    expect(doc.client_id).toBe(MCP_CLIENT_ID);
    expect(new URL(MCP_CLIENT_ID).pathname).toBe('/mcp/client.json');
    expect(doc.token_endpoint_auth_method).toBe('none');
    expect(doc.redirect_uris).toContain('http://127.0.0.1/callback');
    expect(doc.redirect_uris.every((uri: string) => ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname))).toBe(true);
    expect(doc.grant_types).toEqual(['authorization_code', 'refresh_token']);
  });
});
