// AEL's OAuth client metadata document for MCP servers (draft-ietf-oauth-client-id-metadata-document;
// the MCP authorization spec, 2025-11-25 and later; decision 0014, item 5). An authorization server that
// supports client ID metadata documents fetches this URL when the desktop app signs in to an MCP server
// with `client_id=https://ael.run/mcp/client.json`, so no registration is needed.
//
// The app is a native public client: no secret, PKCE with S256, and a loopback redirect whose port the
// operating system picks (RFC 8252, section 7.3: the server must allow any port on the loopback address).
export const MCP_CLIENT_ID = 'https://ael.run/mcp/client.json';

export const mcpClientMetadata = {
  client_id: MCP_CLIENT_ID,
  client_name: 'AEL',
  client_uri: 'https://ael.run',
  tos_uri: 'https://ael.run/terms',
  policy_uri: 'https://ael.run/privacy',
  redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  application_type: 'native',
} as const;
