# SQLiteCG harness plugin

Install Node 24 and the SQLiteCG CLI from this fork. In a checkout, run
`npm ci`, `npm run build`, then `npm install -g .`. Verify that `sqlitecg version`
works on the harness PATH. The plugin launches `sqlitecg serve --mcp` over stdio.
The CLI installer can instead write absolute paths for a desktop client.

For Claude Code and Codex, add the root of this repository as a local marketplace
and install the sqlitecg plugin. Antigravity and Gemini can load this plugin directory.
Use either the harness plugin or `sqlitecg install` to avoid duplicate MCP servers.
The MCP server key and tool names retain the spannercg prefix for compatibility.

Run `sqlitecg index` in a project, or use `sqlitecg connect s3://bucket/prefix --repo team/project`
to cache a published graph. Use `sqlitecg pull team/project` to refresh it.
The harness only needs access to the local cache. Set the same `SQLITECG_HOME`
in the shell and client if their default data directories differ.
