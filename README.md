# pi-obsidian

Pi extension packaging for the [obsidian-mcp](https://github.com/thoreinstein/obsidian-mcp) server: vault agents and session hooks. The MCP server is installed separately and shared by any MCP client.

## What it ships

- **2 agents** (pi-subagents): `librarian` (vault organization) and `vault-researcher` (deep RAG research)
- **Extension hooks** — session-start incremental reindex (catches edits made outside the server; the server reindexes its own writes and validates their frontmatter), and a block on direct `write`/`edit` calls into the vault (the reason names the obsidian-mcp tools to use instead), each logged to `~/.pi/agent/vault-writes.jsonl`
- **`obsidian_deliver` tool** — saves a plan, research, summary, review, spec or discovery note to `working/<project>/<title-slug>-<date>.md` through the server, indexes it, reads it back and returns its `obsidian://` link. Never overwrites a note.
- **Tests** — `./test_extension.sh` (node ≥ 22.18; uses a fake server, never your vault)

## Prerequisites

1. The obsidian-mcp server, cloned and built:

```sh
git clone https://github.com/thoreinstein/obsidian-mcp
cd obsidian-mcp && npm install && npm run build
```

2. Register it as an MCP server in `~/.pi/agent/mcp.json`:

```json
{
  "mcpServers": {
    "obsidian-mcp": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/obsidian-mcp/dist/index.js"]
    }
  }
}
```

3. Set `OBSIDIAN_MCP_ROOT` to the server checkout (default: `~/src/thoreinstein/obsidian-mcp`) so the hooks can call its CLI.

## Install

```sh
pi install git:github.com/thoreinstein/pi-obsidian
```

## Vault setup

First use: ask pi to set your vault (`obsidian_set_vault` tool). The path is persisted to `~/.config/obsidian-mcp/config.json`.
