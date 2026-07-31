// ============================================================
// Varo MCP — OAuth 2.1 Authorization Server (for remote MCP clients)
// Minimal, spec-compliant: Authorization Code + PKCE (S256), public clients,
// Dynamic Client Registration (RFC 7591), AS metadata (RFC 8414),
// Protected Resource metadata (RFC 9728). Login is delegated to WordPress
// (varoriya.com) — WP authenticates the user (incl. Nextend social) and signs
// the user id back with the shared INTERNAL_SECRET. The access token maps to
// the user's generation key, resolved server-to-server from WP.
//
// Storage: Postgres when DATABASE_URL is set (survives restarts), else memory.
// ============================================================
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  saveClient, savePending, takePending, saveCode, takeCode, saveToken, getToken,
} from './oauthstore';

const ISSUER = (process.env.OAUTH_ISSUER || 'https://mcp.varoriya.com').replace(/\/+$/, '');
const WP_BASE = (process.env.WP_BASE || 'https://varoriya.com').replace(/\/+$/, '');
const WP_API_BASE = process.env.WP_API_BASE || 'https://varoriya.com/wp-json/varoroute/v1';
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || '';

const CODE_TTL_MS = 5 * 60 * 1000; // auth code lives 5 min
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // access token 30 days
const HANDOFF_TTL_MS = 5 * 60 * 1000; // WP handoff signature window

// ── stores live in ./oauthstore (Postgres or in-memory) ──

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n = 32) => b64url(randomBytes(n));
const sha256 = (s: string) => createHash('sha256').update(s).digest();

function hmac(data: string): string {
  return b64url(createHmac('sha256', INTERNAL_SECRET).update(data).digest());
}
function safeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function redirect(res: ServerResponse, url: string): void {
  res.writeHead(302, { Location: url });
  res.end();
}
function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      const out: Record<string, string> = {};
      const ct = (req.headers['content-type'] as string) || '';
      try {
        if (ct.includes('application/json')) Object.assign(out, JSON.parse(d || '{}'));
        else for (const [k, v] of new URLSearchParams(d)) out[k] = v;
      } catch {
        /* ignore */
      }
      resolve(out);
    });
    req.on('error', () => resolve({}));
  });
}

/** Resolve/create the user's generation key via WP (server-to-server). */
async function wpUserGenKey(userId: number): Promise<string | null> {
  try {
    const r = await fetch(`${WP_API_BASE}/oauth-user-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Varo-Internal-Secret': INTERNAL_SECRET },
      body: JSON.stringify({ user_id: userId }),
      signal: AbortSignal.timeout(10_000),
    });
    const d = (await r.json().catch(() => ({}))) as { gen_key?: string };
    return r.ok && d.gen_key ? d.gen_key : null;
  } catch {
    return null;
  }
}

/** Look up the gen key + user for a Bearer access token (used by the MCP path). */
export async function resolveAccessToken(token: string): Promise<{ user_id: number; gen_key: string } | null> {
  const rec = await getToken(token);
  if (!rec) return null;
  return { user_id: rec.user_id, gen_key: rec.gen_key };
}

/**
 * Handle OAuth-related routes. Returns true if the request was handled.
 * Routes: /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource,
 *         /register, /authorize, /oauth/callback, /token
 */
export async function handleOAuth(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  // ── Discovery: Protected Resource Metadata (RFC 9728) ──
  if (pathname === '/.well-known/oauth-protected-resource') {
    json(res, 200, {
      resource: `${ISSUER}/mcp`,
      authorization_servers: [ISSUER],
      bearer_methods_supported: ['header'],
    });
    return true;
  }

  // ── Discovery: Authorization Server Metadata (RFC 8414) ──
  if (
    pathname === '/.well-known/oauth-authorization-server' ||
    pathname === '/.well-known/openid-configuration'
  ) {
    json(res, 200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
    return true;
  }

  // ── Dynamic Client Registration (RFC 7591) ──
  if (pathname === '/register' && req.method === 'POST') {
    const body = await readForm(req);
    const redirectUris = Array.isArray((body as { redirect_uris?: unknown }).redirect_uris)
      ? ((body as unknown as { redirect_uris: string[] }).redirect_uris)
      : typeof body.redirect_uris === 'string'
        ? [body.redirect_uris]
        : [];
    const client_id = 'varo-' + rand(12);
    await saveClient({ client_id, redirect_uris: redirectUris });
    json(res, 201, {
      client_id,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
    return true;
  }

  // ── Authorization endpoint: kick off login at WordPress ──
  if (pathname === '/authorize' && req.method === 'GET') {
    const u = new URL(req.url || '', ISSUER);
    const p = u.searchParams;
    const client_id = p.get('client_id') || '';
    const redirect_uri = p.get('redirect_uri') || '';
    const state = p.get('state') || '';
    const code_challenge = p.get('code_challenge') || '';
    const method = p.get('code_challenge_method') || '';

    if (!client_id || !redirect_uri || !code_challenge || method !== 'S256') {
      json(res, 400, { error: 'invalid_request', detail: 'client_id, redirect_uri, S256 code_challenge required' });
      return true;
    }
    // (public clients + DCR: accept any registered client; be lenient if unknown)

    const handoff = rand(24); // opaque state we hand to WP and expect back
    await savePending(handoff, {
      client_id,
      redirect_uri,
      state,
      code_challenge,
      exp: Date.now() + CODE_TTL_MS,
    });
    const ret = `${ISSUER}/oauth/callback`;
    const wpUrl = `${WP_BASE}/?varo_oauth=1&state=${encodeURIComponent(handoff)}&return=${encodeURIComponent(ret)}`;
    redirect(res, wpUrl);
    return true;
  }

  // ── Callback from WordPress (user authenticated + signed) ──
  if (pathname === '/oauth/callback' && req.method === 'GET') {
    const u = new URL(req.url || '', ISSUER);
    const p = u.searchParams;
    const handoff = p.get('state') || '';
    const uid = parseInt(p.get('uid') || '0', 10);
    const exp = parseInt(p.get('exp') || '0', 10);
    const sig = p.get('sig') || '';

    const pend = await takePending(handoff);
    if (!pend || Date.now() > pend.exp) {
      json(res, 400, { error: 'invalid_state' });
      return true;
    }

    // verify WP's HMAC over uid.exp.handoff
    const expected = hmac(`${uid}.${exp}.${handoff}`);
    // NOTE: WP's `exp` is a UNIX time in SECONDS (time()+300); compare in seconds.
    const nowSec = Math.floor(Date.now() / 1000);
    if (!uid || !exp || nowSec > exp || !safeEq(sig, expected)) {
      json(res, 401, { error: 'invalid_signature' });
      return true;
    }

    // issue an authorization code bound to this user + PKCE challenge
    const code = rand(24);
    await saveCode(code, {
      client_id: pend.client_id,
      redirect_uri: pend.redirect_uri,
      code_challenge: pend.code_challenge,
      user_id: uid,
      exp: Date.now() + CODE_TTL_MS,
    });
    const sep = pend.redirect_uri.includes('?') ? '&' : '?';
    redirect(res, `${pend.redirect_uri}${sep}code=${encodeURIComponent(code)}&state=${encodeURIComponent(pend.state)}`);
    return true;
  }

  // ── Token endpoint: exchange code + PKCE verifier for an access token ──
  if (pathname === '/token' && req.method === 'POST') {
    const body = await readForm(req);
    if (body.grant_type !== 'authorization_code') {
      json(res, 400, { error: 'unsupported_grant_type' });
      return true;
    }
    const rec = await takeCode(body.code || '');
    if (!rec || Date.now() > rec.exp) {
      json(res, 400, { error: 'invalid_grant' });
      return true;
    }
    if (body.redirect_uri && body.redirect_uri !== rec.redirect_uri) {
      json(res, 400, { error: 'invalid_grant', detail: 'redirect_uri mismatch' });
      return true;
    }
    // PKCE S256 verify
    const challenge = b64url(sha256(body.code_verifier || ''));
    if (!safeEq(challenge, rec.code_challenge)) {
      json(res, 400, { error: 'invalid_grant', detail: 'PKCE failed' });
      return true;
    }
    // resolve the user's gen key (server-to-server with WP)
    const genKey = await wpUserGenKey(rec.user_id);
    if (!genKey) {
      json(res, 500, { error: 'server_error', detail: 'could not resolve user key' });
      return true;
    }
    const access_token = rand(32);
    await saveToken(access_token, { user_id: rec.user_id, gen_key: genKey, exp: Date.now() + TOKEN_TTL_MS });
    json(res, 200, {
      access_token,
      token_type: 'Bearer',
      expires_in: Math.floor(TOKEN_TTL_MS / 1000),
    });
    return true;
  }

  return false;
}
