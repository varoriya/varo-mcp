// Full remote test against https://mcp.varoriya.com — list + generate.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = new URL(process.env.MCP_URL || 'https://mcp.varoriya.com');
const key = process.env.VARO_API_KEY || '';

const transport = new StreamableHTTPClientTransport(url, {
  requestInit: { headers: key ? { Authorization: `Bearer ${key}` } : {} },
});
const client = new Client({ name: 'remote-smoke', version: '1.0.0' });
await client.connect(transport);

console.log('URL:', url.toString());
const tools = await client.listTools();
console.log('TOOLS:', tools.tools.map((t) => t.name).join(', '));

const g = await client.callTool({
  name: 'varo_generate_image',
  arguments: { model: 'z-image', prompt: 'a friendly robot waving hello, studio lighting', quality: 'Sketch', aspect_ratio: '1:1' },
});
const parts = g.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
for (const p of parts) {
  if (p.type === 'text') console.log('RESULT:', p.text);
  if (p.type === 'image') console.log(`IMAGE inline: ${p.mimeType}, ~${Math.round((p.data?.length ?? 0) * 0.75 / 1024)}KB`);
}

await client.close();
process.exit(0);
