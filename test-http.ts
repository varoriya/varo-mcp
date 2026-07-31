// Smoke test for the REMOTE (Streamable HTTP) transport.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = new URL(process.env.MCP_URL || 'http://127.0.0.1:3200/mcp');
const key = process.env.VARO_API_KEY || '';

const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: key ? { Authorization: `Bearer ${key}` } : {} },
});
const client = new Client({ name: 'http-smoke', version: '1.0.0' });
await client.connect(transport);

const tools = await client.listTools();
console.log('TOOLS:', tools.tools.map((t) => t.name).join(', '));

const res = await client.callTool({ name: 'varo_list_models', arguments: {} });
const text = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text;
console.log('--- varo_list_models (via HTTP) ---');
console.log(text);

await client.close();
process.exit(0);
