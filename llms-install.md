# llms-install.md

Wanderdog is a **local stdio MCP server**. This is the [isaac-douglas fork](https://github.com/isaac-douglas/wanderlog-mcp),
distributed as a tarball on its GitHub releases, not on npm (`npx wanderlog-mcp` installs the upstream package).

## Install method

Use `npx https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz` and set the `WANDERLOG_COOKIE` environment variable. Replace `VERSION` with the newest
[release](https://github.com/isaac-douglas/wanderlog-mcp/releases), and change it to update.

## Required environment variable

- `WANDERLOG_COOKIE` — your Wanderlog `connect.sid` cookie value from your logged-in browser session

This cookie is sensitive and should be treated like a password.

## Setup summary

1. Log in to https://wanderlog.com in your browser.
2. Open browser DevTools.
3. Find the `connect.sid` cookie for `https://wanderlog.com`.
4. Copy its full value.
5. Configure the MCP client to launch `npx https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz` with `WANDERLOG_COOKIE` set to that value.

## Example configuration patterns

### Claude Code

```bash
claude mcp add wanderlog-mcp --env WANDERLOG_COOKIE="s%3A...your value here..." \
  -- npx https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz
```

### Claude Desktop

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "npx",
      "args": [
        "https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"
      ],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

### Cursor

```json
{
  "mcpServers": {
    "wanderlog": {
      "command": "npx",
      "args": [
        "https://github.com/isaac-douglas/wanderlog-mcp/releases/download/vVERSION/wanderlog-mcp-VERSION.tgz"
      ],
      "env": {
        "WANDERLOG_COOKIE": "s%3A...your value here..."
      }
    }
  }
}
```

## Notes for installation agents

- The server speaks stdio MCP and is meant to be launched by an MCP client.
- Do **not** expect useful terminal output when running it directly in a shell.
- If tool calls fail with an auth error, the cookie is expired or incorrect. Capture a fresh `connect.sid` value and update the MCP config.
- Prefer the main `README.md` for full setup, supported clients, troubleshooting, and examples.
