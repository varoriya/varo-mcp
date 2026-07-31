// ============================================================
// Varo MCP — remote HTTP entrypoint (hosted at mcp.varoriya.com)
// Streamable HTTP transport, STATELESS: a fresh server per request.
// The user's key arrives per-request as `Authorization: Bearer varo_gk_...`
// and is forwarded to api.varoriya.com — no install for the user.
// ============================================================
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer } from './tools';
import { handleOAuth, resolveAccessToken } from './oauth';
import { initOAuthStore } from './oauthstore';

const PORT = parseInt(process.env.MCP_PORT || '3200');
const HOST = process.env.MCP_HOST || '127.0.0.1';
const API_BASE = process.env.VARO_API_BASE || 'https://api.varoriya.com';
const ISSUER = (process.env.OAUTH_ISSUER || 'https://mcp.varoriya.com').replace(/\/+$/, '');

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : undefined);
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', () => resolve(undefined));
  });
}

async function keyFrom(req: IncomingMessage): Promise<string> {
  // 1) Authorization: Bearer <token>. Token is EITHER a raw gen key
  //    (varo_gk_..., used by VS Code) OR an OAuth access token (Claude) that
  //    we resolve to the user's gen key.
  const auth = (req.headers['authorization'] as string) || '';
  if (auth.startsWith('Bearer ')) {
    const t = auth.slice(7).trim();
    if (t.startsWith('varo_gk_')) return t;
    const resolved = await resolveAccessToken(t);
    if (resolved) return resolved.gen_key;
    return ''; // unknown/expired token
  }
  const x = req.headers['x-varo-key'];
  if (x) return (Array.isArray(x) ? x[0] : x) || '';
  // 2) interim for clients WITHOUT a header field: key in URL query/path.
  const rawUrl = req.url || '';
  try {
    const u = new URL(rawUrl, 'http://x');
    const q = u.searchParams.get('key') || u.searchParams.get('api_key');
    if (q) return q.trim();
  } catch {
    /* ignore */
  }
  const m = rawUrl.match(/varo_gk_[A-Za-z0-9]+/);
  return m ? m[0] : '';
}

const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // CORS (harmless for server-to-server; needed by some clients)
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Varo-Key, Mcp-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  const pathname = (() => {
    try {
      return new URL(req.url || '', 'http://x').pathname;
    } catch {
      return req.url || '';
    }
  })();

  // OAuth 2.1 endpoints (discovery, register, authorize, callback, token).
  if (await handleOAuth(req, res, pathname)) return;

  if (req.method === 'GET' && pathname.startsWith('/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'varo-mcp-http' }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'method_not_allowed' }));
    return;
  }

  // Auth: resolve a gen key from header/URL/OAuth token. No auth -> 401 with
  // WWW-Authenticate so OAuth-capable clients (Claude) start the login flow.
  const genKey = await keyFrom(req);
  if (!genKey) {
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`,
    });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  // Stateless: one server + transport per request, keyed by the caller's token.
  const server = buildServer(genKey, API_BASE);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true, // single JSON response (no SSE) — broadest client support
  });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    const body = await readBody(req);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal_error' }));
    }
    console.error('[varo-mcp-http] error:', (e as Error).message);
  }
});

httpServer.listen(PORT, HOST, () => {
  console.log(`[varo-mcp-http] listening on http://${HOST}:${PORT}  ·  base=${API_BASE}`);
});

// Initialize the OAuth store (create tables if using Postgres).
initOAuthStore().catch((e) => console.error('[varo-mcp-http] oauth store init failed:', (e as Error).message));
