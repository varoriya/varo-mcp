// Smoke test: spawn the varo-mcp server over stdio, list tools, call a tool.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const transport = new StdioClientTransport({
  command: 'bun',
  args: ['src/index.ts'],
  env: { ...process.env } as Record<string, string>,
});
const client = new Client({ name: 'smoke', version: '1.0.0' });
await client.connect(transport);

const tools = await client.listTools();
console.log('TOOLS:', tools.tools.map((t) => t.name).join(', '));

const res = await client.callTool({ name: 'varo_list_models', arguments: {} });
const text = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text;
console.log('--- varo_list_models ---');
console.log(text);

if (process.env.VARO_API_KEY) {
  console.log('--- varo_generate_image (z-image) ---');
  const g = await client.callTool({
    name: 'varo_generate_image',
    arguments: { model: 'z-image', prompt: 'a red vintage bicycle by a canal, soft morning light', quality: '1K', aspect_ratio: '16:9' },
  });
  const parts = g.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  for (const p of parts) {
    if (p.type === 'text') console.log('TEXT:', p.text);
    if (p.type === 'image') console.log(`IMAGE: ${p.mimeType}, ${Math.round((p.data?.length ?? 0) * 0.75 / 1024)}KB inline`);
  }
}

await client.close();
process.exit(0);

