# Varo MCP

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-server-blue)](https://modelcontextprotocol.io)
[![GitHub](https://img.shields.io/badge/GitHub-varo--mcp-181717?logo=github)](https://github.com/varoriya/varo-mcp)

Image-generation tools for AI agents. A thin [Model Context Protocol](https://modelcontextprotocol.io)
server that wraps the **Varo Generate API** (`api.varoriya.com`) — so agents
like VS Code Copilot, Claude Desktop, and Cursor can create images directly.

## Tools

| Tool | What it does |
|------|--------------|
| `varo_list_models` | List models, prices, qualities, aspect ratios (no key needed) |
| `varo_quote_price` | Coin cost of a request without creating it |
| `varo_generate_image` | Generate an image (submits + waits) → returns the image + CDN URL |
| `varo_get_job` | Check a job by `job_id` (for long jobs) |

## Setup

```bash
bun install
```

Get a generation key (`varo_gk_…`) from https://varoriya.com.

### VS Code — `.vscode/mcp.json`
```json
{
  "servers": {
    "varo": {
      "command": "bun",
      "args": ["C:/Projects/varoriya/varo-mcp/src/index.ts"],
      "env": { "VARO_API_KEY": "varo_gk_xxxxxxxx" }
    }
  }
}
```

### Claude Desktop — `claude_desktop_config.json`
```json
{
  "mcpServers": {
    "varo": {
      "command": "bun",
      "args": ["C:/Projects/varoriya/varo-mcp/src/index.ts"],
      "env": { "VARO_API_KEY": "varo_gk_xxxxxxxx" }
    }
  }
}
```

Restart the client. Then just ask:
> "Generate a 16:9 image of a lighthouse at sunrise with z-image."

The agent calls `varo_generate_image` and shows you the result.

## Env

| Var | Default | Notes |
|-----|---------|-------|
| `VARO_API_KEY` | — | Your `varo_gk_…` key. Required for generate/quote. |
| `VARO_API_BASE` | `https://api.varoriya.com` | API base URL. |

## Smoke test
```bash
VARO_API_KEY=varo_gk_xxxx bun test-client.ts
```

## Links

- **Get an API key:** [varoriya.com](https://varoriya.com)
- **Varo Generate:** [api.varoriya.com/gen/](https://api.varoriya.com/gen/)
- **GitHub:** [github.com/varoriya/varo-mcp](https://github.com/varoriya/varo-mcp)
- **Report an issue:** [github.com/varoriya/varo-mcp/issues](https://github.com/varoriya/varo-mcp/issues)

## License

[MIT](LICENSE)

