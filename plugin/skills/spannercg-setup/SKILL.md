---
name: spannercg-setup
description: Configure SQLiteCG to query an indexed checkout or cache a team's published SQLite index from S3.
---

Check `sqlitecg version` and `sqlitecg repos`. If the CLI is absent, follow the plugin README to build it from the fork and install it on the harness PATH.

For a local checkout, use `sqlitecg index <project>` when the user wants to index it. For a shared graph, use the team's S3 URI with `sqlitecg connect s3://bucket/prefix` to list published IDs, then `sqlitecg pull <id>`. Use the AWS SDK credential chain in the shell. Never put credentials in the plugin config or chat.

Verify `sqlitecg status --repo <id>` and a known query. The harness must use the same local cache directory as the shell. Queries work offline. Refresh a cached index with `pull` and a local checkout with `sync`.
