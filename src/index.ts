#!/usr/bin/env node
// ============================================================
// Varo MCP — stdio entrypoint (local: VS Code, Claude Desktop, Cursor)
// Key comes from env. For the hosted remote server see http.ts.
// IMPORTANT: never write to stdout except via the transport — logs go to stderr.
// ============================================================
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './tools';

const API_BASE = process.env.VARO_API_BASE || 'https://api.varoriya.com';
const API_KEY = process.env.VARO_API_KEY || '';

const server = buildServer(API_KEY, API_BASE);
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[varo-mcp] stdio connected · base=${API_BASE} · key=${API_KEY ? 'set' : 'MISSING'}`);
