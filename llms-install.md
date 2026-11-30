# Installing the CubiBase MCP server

These instructions are for AI agents (such as Cline) setting up the CubiBase MCP server for a user.

## What it is

`@cubibasehq/mcp` is a local (stdio) MCP server, published on npm, that lets an agent operate a CubiBase backend: projects, schema (tables, columns, policies, triggers, indexes, types, views), rows, read-only SQL, storage, functions, logs, Data API and offline docs search. Source: `packages/mcp` in this repository.

## Requirements

- Node.js 20 or newer (`npx` available on PATH).
- A CubiBase account (https://console.cubibase.com) and a personal access token.

## Steps

1. Ask the user for a CubiBase personal access token. They create it in the CubiBase Console under **Account → Access tokens**. It starts with `cb_pat_`. Suggest the `read` scope for exploration, `write` for building, `admin` only for destructive operations.
2. Optionally ask for a project secret key (`cb_sec_...`, from the project's API keys) if the user wants the Data API tools. It is not required.
3. Add this entry to the MCP settings file (for Cline: `cline_mcp_settings.json`), replacing the placeholder values:

```json
{
  "mcpServers": {
    "cubibase": {
      "command": "npx",
      "args": ["-y", "@cubibasehq/mcp"],
      "env": {
        "CUBIBASE_TOKEN": "cb_pat_..."
      }
    }
  }
}
```

4. Optional environment variables:
   - `CUBIBASE_SERVICE_KEY` — project secret key; enables Data API tools (row-level security still applies).
   - `CUBIBASE_READ_ONLY=1` — hides every mutating tool (safe exploration).
   - `CUBIBASE_FEATURES` — comma-separated tool groups to expose: `projects,database,storage,functions,data,observability,docs` (default: all).
   - `CUBIBASE_API_URL` — control plane URL; defaults to `https://api.cubibase.com`.
5. Verify: call `cubibase_search_docs` with `{"query": "quickstart"}` (works offline), then `cubibase_list_projects` (confirms the token is valid).

## Troubleshooting

- `CUBIBASE_TOKEN is required` on startup: the `env` block is missing the token.
- `401 invalid_access_token`: the token is wrong, expired or revoked; create a new one in the Console.
- `403 insufficient_scope`: the token's scope is too low for the tool; use a `write` or `admin` token.
- `429`: wait for the `retryAfterSeconds` value before retrying.

Docs: https://cubibase.com/docs/agents
