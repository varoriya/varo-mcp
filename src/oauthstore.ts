// ============================================================
// Varo MCP — OAuth store (Postgres when DATABASE_URL is set, else in-memory)
// Persisting clients/codes/tokens/pending means OAuth connections survive a
// service restart (in-memory would drop every logged-in user on deploy).
// ============================================================
import postgres from 'postgres';

const DB_URL = process.env.DATABASE_URL || '';
export const HAS_DB = Boolean(DB_URL);

let sql: ReturnType<typeof postgres> | null = null;
function db(): ReturnType<typeof postgres> {
  if (!sql) sql = postgres(DB_URL, { max: 5, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

export interface ClientRec { client_id: string; redirect_uris: string[] }
export interface CodeRec {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  user_id: number;
  exp: number; // ms epoch
}
export interface TokenRec { user_id: number; gen_key: string; exp: number }
export interface PendingRec {
  client_id: string;
  redirect_uri: string;
  state: string;
  code_challenge: string;
  exp: number;
}

// ── in-memory fallback ──
const mClients = new Map<string, ClientRec>();
const mCodes = new Map<string, CodeRec>();
const mTokens = new Map<string, TokenRec>();
const mPending = new Map<string, PendingRec>();

export async function initOAuthStore(): Promise<void> {
  if (!HAS_DB) return;
  const s = db();
  await s`CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY, redirect_uris JSONB NOT NULL DEFAULT '[]'::jsonb,
    created TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await s`CREATE TABLE IF NOT EXISTS oauth_codes (
    code TEXT PRIMARY KEY, client_id TEXT, redirect_uri TEXT, code_challenge TEXT,
    user_id BIGINT, exp BIGINT)`;
  await s`CREATE TABLE IF NOT EXISTS oauth_tokens (
    token TEXT PRIMARY KEY, user_id BIGINT, gen_key TEXT, exp BIGINT)`;
  await s`CREATE TABLE IF NOT EXISTS oauth_pending (
    handoff TEXT PRIMARY KEY, client_id TEXT, redirect_uri TEXT, state TEXT,
    code_challenge TEXT, exp BIGINT)`;
  // opportunistic cleanup of expired rows
  const now = Date.now();
  await s`DELETE FROM oauth_codes WHERE exp < ${now}`;
  await s`DELETE FROM oauth_tokens WHERE exp < ${now}`;
  await s`DELETE FROM oauth_pending WHERE exp < ${now}`;
}

export async function saveClient(c: ClientRec): Promise<void> {
  if (!HAS_DB) { mClients.set(c.client_id, c); return; }
  await db()`INSERT INTO oauth_clients (client_id, redirect_uris)
    VALUES (${c.client_id}, ${db().json(c.redirect_uris)})
    ON CONFLICT (client_id) DO NOTHING`;
}

export async function savePending(handoff: string, p: PendingRec): Promise<void> {
  if (!HAS_DB) { mPending.set(handoff, p); return; }
  await db()`INSERT INTO oauth_pending (handoff, client_id, redirect_uri, state, code_challenge, exp)
    VALUES (${handoff}, ${p.client_id}, ${p.redirect_uri}, ${p.state}, ${p.code_challenge}, ${p.exp})
    ON CONFLICT (handoff) DO UPDATE SET client_id=EXCLUDED.client_id,
      redirect_uri=EXCLUDED.redirect_uri, state=EXCLUDED.state,
      code_challenge=EXCLUDED.code_challenge, exp=EXCLUDED.exp`;
}
export async function takePending(handoff: string): Promise<PendingRec | null> {
  if (!HAS_DB) { const p = mPending.get(handoff) || null; mPending.delete(handoff); return p; }
  const rows = (await db()`DELETE FROM oauth_pending WHERE handoff=${handoff}
    RETURNING client_id, redirect_uri, state, code_challenge, exp`) as unknown as Array<Record<string, unknown>>;
  if (!rows.length) return null;
  const r = rows[0];
  return {
    client_id: r.client_id as string, redirect_uri: r.redirect_uri as string,
    state: r.state as string, code_challenge: r.code_challenge as string, exp: Number(r.exp),
  };
}

export async function saveCode(code: string, c: CodeRec): Promise<void> {
  if (!HAS_DB) { mCodes.set(code, c); return; }
  await db()`INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, user_id, exp)
    VALUES (${code}, ${c.client_id}, ${c.redirect_uri}, ${c.code_challenge}, ${c.user_id}, ${c.exp})`;
}
export async function takeCode(code: string): Promise<CodeRec | null> {
  if (!HAS_DB) { const c = mCodes.get(code) || null; mCodes.delete(code); return c; }
  const rows = (await db()`DELETE FROM oauth_codes WHERE code=${code}
    RETURNING client_id, redirect_uri, code_challenge, user_id, exp`) as unknown as Array<Record<string, unknown>>;
  if (!rows.length) return null;
  const r = rows[0];
  return {
    client_id: r.client_id as string, redirect_uri: r.redirect_uri as string,
    code_challenge: r.code_challenge as string, user_id: Number(r.user_id), exp: Number(r.exp),
  };
}

export async function saveToken(token: string, t: TokenRec): Promise<void> {
  if (!HAS_DB) { mTokens.set(token, t); return; }
  await db()`INSERT INTO oauth_tokens (token, user_id, gen_key, exp)
    VALUES (${token}, ${t.user_id}, ${t.gen_key}, ${t.exp})`;
}
export async function getToken(token: string): Promise<TokenRec | null> {
  if (!HAS_DB) {
    const t = mTokens.get(token) || null;
    if (t && Date.now() > t.exp) { mTokens.delete(token); return null; }
    return t;
  }
  const rows = (await db()`SELECT user_id, gen_key, exp FROM oauth_tokens WHERE token=${token}`) as unknown as Array<Record<string, unknown>>;
  if (!rows.length) return null;
  const r = rows[0];
  const exp = Number(r.exp);
  if (Date.now() > exp) { await db()`DELETE FROM oauth_tokens WHERE token=${token}`; return null; }
  return { user_id: Number(r.user_id), gen_key: r.gen_key as string, exp };
}
