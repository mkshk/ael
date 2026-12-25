// https://ael.run/mcp/client.json: the desktop app's OAuth client metadata document (lib/mcp-client.ts).
import { mcpClientMetadata } from '../../../lib/mcp-client';

export const dynamic = 'force-static';

export function GET(): Response {
  return new Response(JSON.stringify(mcpClientMetadata, null, 2) + '\n', {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  });
}
